import { randomUUID } from 'node:crypto';
import { accounts, box, config, deleteAccountData, deployments, nodeHealthInterval, nodes, remnaNodes } from './store.js';
import { ApiError, cloudLabel, cloudProvider, compatibility, modelContext, resolveModel } from './providers.js';
import { cloudAvailability, cloudInstanceLabel, cloudRegions, cloudUbuntu, createCloudInstance, deleteCloudInstance, deploymentPlans, findCloudInstance, getCloudInstance } from './cloud.js';
import { cdnUserData, provisionRemote, remoteKeys, remoteLogs, switchRemoteModel, userData } from './remote.js';
import { attachDeployment, nodeOperationInProgress as cdnBusy, nodeSettings, routes } from './cdn.js';
import { attachCloudDeployment, deploymentSettings as remnaSettings, nodeOperationInProgress as remnaBusy } from './remna.js';

export const IDLE_MS = 60 * 60 * 1000;
const provisionMs = Number(process.env.PROVISION_MINUTES || 60) * 60000;
if (!Number.isFinite(provisionMs) || provisionMs < 60000) throw new Error('PROVISION_MINUTES must be at least 1');
const busy = new Set();
const active = new Map();

export function accountById(id) {
  const account = typeof id === 'string' ? accounts.get(id) : null;
  if (!account) throw new ApiError(404, 'Аккаунт не найден');
  return account;
}

export function deploymentById(id) {
  const deployment = deployments.get(id);
  if (!deployment) throw new ApiError(404, 'Развёртывание не найдено');
  return deployment;
}

export function removeAccount(id) {
  const account = accountById(id);
  const related = deployments.all().filter(d => d.accountId === id);
  if (related.some(d => busy.has(d.id) || active.has(d.id) || cdnBusy(d.id) || remnaBusy(d.id))) {
    throw new ApiError(409, 'Дождитесь завершения текущих операций с нодами и повторите удаление');
  }
  if (!accountUnavailable(account, related) && related.some(d => !['deleted', 'create_failed'].includes(d.status))) {
    throw new ApiError(409, 'Сначала выключите все ноды этого аккаунта, созданные через панель, и дождитесь завершения операций. Внешние инстансы выключать не требуется.');
  }
  deleteAccountData(id);
}

function accountUnavailable(account, related) {
  const snapshot = account.statusSnapshot;
  const accessDenied = /(?:Vultr|Linode): HTTP (?:401|403)\b/i;
  if (snapshot?.status === 'closed' || (snapshot?.status === 'error' &&
    (accessDenied.test(snapshot.error ?? '') || /(?:Vultr|Linode): запрос не завершён/i.test(snapshot.error ?? '')))) return true;
  return related.some(d => d.status === 'delete_failed' && accessDenied.test(d.step ?? '') &&
    (snapshot?.status !== 'online' || d.logs?.at(-1)?.time > snapshot.updatedAt));
}

export function deploymentView(d) {
  const account = accounts.get(d.accountId);
  return {
    id: d.id, accountId: d.accountId, accountName: account?.name, accountProvider: cloudProvider(account), instanceId: d.instanceId,
    deploymentType: d.deploymentType ?? 'gpu',
    plan: d.plan, region: d.region, location: d.location, status: d.status, ip: d.ip, step: d.step, model: d.model?.display || d.cdn?.name || d.remna?.name,
    cdn: d.cdn, providerError: d.providerError,
    modelName: d.model?.name, file: d.model?.file, createdAt: d.createdAt, lastActivity: d.lastActivity,
    context: d.model?.context,
    pendingModel: d.modelChange?.model.display,
    modelChangeStage: d.status === 'switching' ? (d.modelChange?.phase === 'pulling' ? 1 : 0) : undefined,
    progress: { stage: d.status === 'ready' ? 4 : d.status === 'awaiting_dns' ? 1 : d.status === 'provisioning' ? (d.phase === 'model' ? 2 : 1) : 0 },
    active: active.get(d.id) || 0, expiresAt: d.model && d.status === 'ready' && !active.get(d.id) ? d.lastActivity + IDLE_MS : null,
  };
}

export async function requestModelChange(id, input) {
  const current = deploymentById(id);
  const ensureReady = () => {
    const d = deploymentById(id);
    if (!d.model || d.status !== 'ready' || d.deleteRequested || idleExpired(d) || !d.instanceId || !d.keys
      || d.instanceId !== current.instanceId || d.modelRevision !== current.modelRevision) {
      throw new ApiError(409, 'Нода больше не готова к смене модели');
    }
    if (active.has(id)) throw new ApiError(409, 'Дождитесь завершения запросов к модели');
    return d;
  };
  ensureReady();
  const { model, fit } = await checkDeployment({ ...current, model: input.model, context: input.context });
  ensureReady();
  if (model.source === current.model.source && model.context.tokens === current.model.context?.tokens
    && (model.source === 'hf' ? model.url === current.model.url : model.name === (current.model.baseName || current.model.name))) {
    throw new ApiError(409, 'Эта модель уже установлена');
  }
  if ((fit.status !== 'likely' || fit.context.warning) && input.confirmFit !== true) throw new ApiError(400, 'Подтвердите смену модели с предупреждением о совместимости');
  const changeId = randomUUID();
  const nextModel = installableModel(model, changeId);
  const step = 'Установка новой модели';
  const next = update(id, { status: 'switching', step, modelChange: { id: changeId, model: nextModel, startedAt: Date.now() } }, `${step}: ${model.display}`);
  void processDeployment(id);
  return deploymentView(next);
}

export function update(id, changes, message) {
  const current = deploymentById(id);
  const logs = message ? [...current.logs, { time: Date.now(), message }].slice(-100) : current.logs;
  const next = { ...current, ...changes, logs };
  deployments.set(id, next);
  return next;
}

export function idleExpired(d, now = Date.now()) {
  return (d.deploymentType ?? 'gpu') === 'gpu' && d.status === 'ready' && !active.has(d.id) && now - d.lastActivity >= IDLE_MS;
}

export async function checkDeployment(input) {
  const deploymentType = input.deploymentType ?? 'gpu';
  if (!['gpu', 'cdn', 'remna'].includes(deploymentType)) throw new ApiError(400, 'Этот тип развёртывания пока недоступен');
  const account = accountById(input.accountId);
  if (typeof input.plan !== 'string' || typeof input.region !== 'string' || !/^[a-z0-9-]{2,32}$/.test(input.region)) {
    throw new ApiError(400, 'Выберите регион и тариф');
  }
  const plans = await deploymentPlans(account, deploymentType);
  const model = deploymentType === 'gpu' ? await resolveModel(input.model) : null;
  const plan = plans.find(p => p.id === input.plan);
  if (!plan) throw new ApiError(400, 'Выберите тариф');
  if (!plan.locations?.includes(input.region)) {
    throw new ApiError(400, 'Выберите регион, в котором доступен тариф');
  }
  if (deploymentType !== 'gpu') {
    if (deploymentType === 'remna') return { account, deploymentType, plan, remna: remnaSettings(input.remna), fit: { status: 'likely' } };
    const cdn = nodeSettings(input.cdn);
    if (routes().routes.some(route => route.sni === cdn.domain)) throw new ApiError(400, 'Домен резервной страницы уже используется маршрутом');
    return { account, deploymentType, plan, cdn, fit: { status: 'likely', reason: 'Тариф подходит для HAProxy и TLS-заглушки.' } };
  }
  const fit = compatibility(plan, model);
  const context = modelContext(fit, input.context);
  return { account, deploymentType, plan, model: { ...model, context }, fit: { ...fit, context } };
}

function installableModel(model, id) {
  return { ...model, baseName: model.source === 'ollama' ? model.name : undefined, name: `deployed-model-${id}:latest` };
}

export async function launch(input) {
  if (input.confirmPaid !== true) throw new ApiError(400, 'Подтвердите создание платного инстанса');
  const { account, deploymentType, model, cdn, remna, plan, fit } = await checkDeployment(input);
  if ((fit.status !== 'likely' || fit.context?.warning) && input.confirmFit !== true) throw new ApiError(400, 'Подтвердите запуск с предупреждением о совместимости');
  const [availablePlans, osId, regions] = await Promise.all([
    cloudAvailability(account, input.region), cloudUbuntu(account), cloudRegions(account),
  ]);
  if (!availablePlans.includes(plan.id)) throw new ApiError(409, 'Сейчас тариф недоступен в выбранном регионе');
  if (cdn && routes().routes.some(route => route.sni === cdn.domain)) throw new ApiError(409, 'Домен резервной страницы уже используется маршрутом');
  const id = randomUUID();
  const region = regions.find(region => region.id === input.region);
  accountById(account.id);
  const deployment = {
    id, label: cloudInstanceLabel(account, id), osId, region: input.region, plan: plan.id,
    location: region ? { city: region.city, country: region.country } : undefined,
    accountId: account.id, deploymentType, model: model ? installableModel(model, id) : null, cdn, remna, status: 'queued', step: 'Ожидает создания', createdAt: Date.now(),
    keys: remoteKeys(), apiKey: model ? box.seal(randomUUID() + randomUUID()) : null, logs: [],
  };
  deployments.set(id, deployment);
  void processDeployment(id);
  return deploymentView(deploymentById(id));
}

export async function restartDeployment(id) {
  if (busy.has(id)) throw new ApiError(409, 'Операция уже выполняется');
  const previous = deploymentById(id);
  if (!['deleted', 'create_failed'].includes(previous.status)) throw new ApiError(409, 'Сначала дождитесь выключения сервера');
  busy.add(id);
  try {
    const account = accountById(previous.accountId);
    const [plans, available] = await Promise.all([
      deploymentPlans(account, previous.deploymentType ?? 'gpu'), cloudAvailability(account, previous.region),
    ]);
    const plan = plans.find(plan => plan.id === previous.plan);
    if (previous.cdn && routes().routes.some(route => route.sni === previous.cdn.domain)) throw new ApiError(409, 'Домен резервной страницы уже используется маршрутом');
    if (!plan?.locations?.includes(previous.region) || !available.includes(previous.plan)) {
      throw new ApiError(409, 'Сохранённый тариф сейчас недоступен в выбранном регионе');
    }
    const next = update(id, {
      status: 'queued', step: 'Повторный запуск', label: cloudInstanceLabel(account, randomUUID()),
      instanceId: null, ip: null, keys: remoteKeys(), apiKey: previous.model ? previous.apiKey || box.seal(randomUUID() + randomUUID()) : null,
      deleteRequested: false, lastActivity: null, lastCheck: null, provisionStartedAt: null,
      phase: null, diagnostic: null, providerError: null, providerRetryAt: null, createdAt: Date.now(),
    }, 'Повторный платный запуск с сохранёнными настройками');
    return deploymentView(next);
  } finally {
    busy.delete(id);
    if (deployments.get(id)?.status === 'queued') void processDeployment(id);
  }
}

export function removeDeployment(id) {
  const d = deploymentById(id);
  if (!['deleted', 'create_failed'].includes(d.status) || busy.has(id) || active.has(id)) {
    throw new ApiError(409, 'Сначала выключите ноду и дождитесь завершения операции');
  }
  config.delete(`deployment:${id}`);
  nodes.delete(id);
  remnaNodes.delete(id);
  deployments.delete(id);
}

export function requestDelete(id) {
  const d = deploymentById(id);
  if (d.status === 'switching') throw new ApiError(409, 'Дождитесь завершения смены модели');
  if (d.status === 'deleted' || d.status === 'create_failed') return deploymentView(d);
  if (active.get(id)) throw new ApiError(409, 'Дождитесь завершения запросов к модели');
  if (d.status === 'queued') {
    return deploymentView(update(id, { status: 'deleted', step: 'Выключен: запуск отменён', keys: null }, 'Запуск отменён'));
  }
  const next = update(id, { deleteRequested: true, providerRetryAt: null, step: 'Запрошено удаление' }, 'Запрошено удаление');
  void processDeployment(id);
  return deploymentView(next);
}

export function acquire(id) {
  const d = deploymentById(id);
  if (d.status !== 'ready' || d.deleteRequested) throw new ApiError(409, 'Модель недоступна');
  if ((active.get(id) || 0) >= 4) throw new ApiError(429, 'Слишком много запросов к модели');
  if (idleExpired(d)) throw new ApiError(409, 'Время простоя истекло; инстанс удаляется');
  update(id, { lastActivity: Date.now() });
  active.set(id, (active.get(id) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = active.get(id) - 1;
    if (count) active.set(id, count); else active.delete(id);
    update(id, { lastActivity: Date.now() });
  };
}

async function processDeployment(id) {
  if (busy.has(id)) return;
  busy.add(id);
  try {
    let d = deploymentById(id);
    if (['deleted', 'create_failed'].includes(d.status) || (d.status === 'delete_failed' && !d.deleteRequested) || Date.now() < (d.providerRetryAt || 0)) return;
    const account = accountById(d.accountId);
    if (!['vultr', 'linode'].includes(cloudProvider(account))) throw new ApiError(400, 'Этот провайдер пока не поддерживается');
    const provider = cloudLabel(account);
    if (d.status === 'queued') {
      if (d.deleteRequested) return;
      const cloudConfig = ['cdn', 'remna'].includes(d.deploymentType) ? cdnUserData(d) : userData(d);
      update(id, { status: 'creating', step: 'Провайдер создаёт инстанс' }, 'Провайдеру отправлен запрос на создание инстанса');
      let result;
      try { result = await createCloudInstance(account, d, cloudConfig); }
      catch (error) {
        if ([400, 401, 403, 404, 409, 422, 429].includes(error.upstreamStatus)) {
          update(id, { status: 'create_failed', step: error.message, keys: null }, error.message);
        } else update(id, { step: 'Ожидается подтверждение провайдера' }, 'Ответ о создании не получен; панель ищет инстанс по уникальной метке');
        return;
      }
      if (!result?.id) {
        update(id, { step: 'Ожидается подтверждение провайдера' }, `${provider} не вернул ID; панель ищет инстанс по уникальной метке`);
        return;
      }
      d = update(id, { instanceId: result.id, status: 'provisioning', step: 'Подготовка Ubuntu', provisionStartedAt: Date.now() }, 'Инстанс создан');
    }

    if (d.status === 'creating') {
      const match = await findCloudInstance(account, d.label);
      if (!match) return;
      d = update(id, { instanceId: match.id, status: 'provisioning', step: 'Подготовка Ubuntu', provisionStartedAt: Date.now() }, 'Инстанс найден по метке');
    }

    const idle = idleExpired(d);
    const expired = d.status === 'provisioning' && Date.now() - (d.provisionStartedAt ?? d.createdAt) >= provisionMs;
    if (d.status === 'deleting' || d.deleteRequested || idle || expired) {
      if (active.has(id)) return;
      const reason = idle ? '60 минут простоя' : expired ? 'Истёк тайм-аут установки' : 'Удаление инстанса';
      if (d.status !== 'deleting') {
        const collectLogs = d.status === 'provisioning' && d.ip && d.keys && !d.diagnostic;
        d = update(id, { status: 'deleting', step: reason }, reason);
        if (collectLogs) {
          const diagnostic = await remoteLogs(d).catch(() => '');
          if (diagnostic.trim()) update(id, { diagnostic: diagnostic.slice(-6000) });
        }
      }
      try {
        const instance = await getCloudInstance(account, d.instanceId);
        if (!d.label || instance?.id !== d.instanceId || !Array.isArray(instance.tags) || !instance.tags.includes(d.label)) {
          throw new ApiError(409, `Удаление заблокировано: ${provider} не подтвердил метку владения Node Router`);
        }
        await deleteCloudInstance(account, d.instanceId);
      }
      catch (error) {
        if ([401, 403].includes(error.upstreamStatus) || error.status === 409) {
          update(id, { status: 'delete_failed', deleteRequested: false, providerError: null, step: error.message }, error.message);
          return;
        }
        if (error.upstreamStatus !== 404) throw error;
      }
      nodes.delete(id);
      remnaNodes.delete(id);
      update(id, { status: 'deleted', deleteRequested: false, providerError: null, step: 'Выключен: сервер удалён у провайдера', keys: null, ip: null }, 'Инстанс удалён у провайдера; настройки сохранены для повторного запуска');
      return;
    }

    if (d.status === 'switching') {
      if (Date.now() - d.modelChange.startedAt >= provisionMs) {
        update(id, { status: 'ready', modelChange: null, lastActivity: Date.now(), step: 'Истёк тайм-аут смены; прежняя модель доступна' }, 'Истёк тайм-аут смены модели');
        return;
      }
      const result = await switchRemoteModel(d, Math.floor(provisionMs / 1000)).catch(() => null);
      if (result?.state === 'ready') {
        update(id, { model: d.modelChange.model, modelRevision: d.modelChange.id, status: 'ready', modelChange: null, lastActivity: Date.now(), step: 'Новая модель готова', diagnostic: null }, `Модель изменена: ${d.modelChange.model.display}`);
      } else if (result?.state === 'failed') {
        const diagnostic = result.diagnostic?.replace(/hf_[a-zA-Z0-9]+/g, '[скрытый токен]').slice(-3000);
        update(id, { status: 'ready', modelChange: null, lastActivity: Date.now(), step: 'Смена не удалась; прежняя модель доступна', diagnostic }, `Ошибка смены модели${diagnostic ? `: ${diagnostic.slice(-1200)}` : ''}`);
      } else if (result?.state === 'pulling' && d.modelChange.phase !== 'pulling') {
        update(id, { step: 'Загрузка и установка новой модели', modelChange: { ...d.modelChange, phase: 'pulling' } });
      }
      return;
    }

    if (['ready', 'provision_failed', 'awaiting_dns'].includes(d.status)) {
      if (!d.providerError && Date.now() - (d.lastCheck || 0) < nodeHealthInterval()) return;
      d = update(id, { lastCheck: Date.now() });
    }
    let instance;
    try { instance = await getCloudInstance(account, d.instanceId); }
    catch (error) {
      if (error.upstreamStatus !== 404) throw error;
      if (d.status === 'provisioning' && Date.now() - (d.provisionStartedAt ?? d.createdAt) < 120000) return;
      nodes.delete(id);
      remnaNodes.delete(id);
      update(id, { status: 'deleted', deleteRequested: false, providerError: null, step: 'Выключен: инстанс не найден у провайдера', keys: null, ip: null }, 'Инстанс не найден у провайдера');
      return;
    }
    if (!instance?.id) throw new ApiError(502, `${provider} не вернул данные инстанса`);
    d = update(id, { ip: instance.main_ip, lastCheck: Date.now(), providerError: null, providerRetryAt: null });
    if (d.deleteRequested) return;
    if (d.deploymentType === 'remna') {
      if (instance.status === 'active' && instance.power_status === 'running') {
        const node = attachCloudDeployment(d);
        if (node?.status === 'awaiting_dns') {
          if (d.status !== 'awaiting_dns') update(id, { status: 'awaiting_dns', step: node.step }, node.step);
        } else if (node?.status === 'error') {
          update(id, { status: 'provision_failed', step: 'Ошибка установки Remnawave · повтор во вкладке Remnawave' });
        } else if (node && ['ready', 'prepared'].includes(node.status)) {
          update(id, { status: 'ready', step: node.step });
        } else if (d.status === 'provisioning' || d.status === 'provision_failed') {
          update(id, { status: 'provisioning', step: node?.step || 'Ожидается IP сервера',
            provisionStartedAt: node?.startedAt ?? d.provisionStartedAt });
        }
      }
      return;
    }
    if (d.deploymentType === 'cdn') {
      if (instance.status === 'active' && instance.power_status === 'running') {
        attachDeployment(d);
        const node = nodes.get(d.id);
        if (node?.appliedRevision) update(id, { status: 'ready', step: node.status === 'ready' ? 'CDN-нода готова' : 'Контейнеры установлены · статус TLS в «Серверы / CDN»' });
        else if (d.status === 'provisioning') update(id, { step: node?.step || 'Установка HAProxy и заглушки' });
      }
      return;
    }
    if (d.status !== 'provisioning' || d.deleteRequested || instance.status !== 'active' || instance.power_status !== 'running') return;
    const provision = await provisionRemote(d).catch(() => null);
    if (!provision) return;
    const state = provision.state;
    if (deploymentById(id).deleteRequested) return;
    if (state === 'ready') {
      update(id, { status: 'ready', step: 'Модель готова', lastActivity: Date.now(), diagnostic: null }, 'Модель готова; запущен таймер простоя');
      return;
    }
    const step = {
      boot: 'Ubuntu, драйвер NVIDIA и Ollama',
      bootstrap_failed: 'Настройка Ubuntu, NVIDIA или Ollama завершилась ошибкой',
      pulling: 'Загрузка и импорт модели',
      install_error: 'Не удалось запустить установку модели, панель повторит попытку',
      failed: 'Импорт модели завершился ошибкой',
    }[state];
    if (!step) return;
    const phase = ['boot', 'bootstrap_failed'].includes(state) ? d.phase || 'bootstrap' : 'model';
    if (state === 'boot' && d.phase === 'model' && !provision.diagnostic) return;
    if (provision.diagnostic) {
      const diagnostic = provision.diagnostic.replace(/hf_[a-zA-Z0-9]+/g, '[скрытый токен]').slice(-3000);
      if (diagnostic !== d.diagnostic || step !== d.step) update(id, { step, phase, diagnostic }, `${step}: ${diagnostic.slice(-1200)}`);
    } else if (step !== d.step) {
      update(id, { step, phase }, step);
    }
  } catch (error) {
    const d = deploymentById(id);
    const message = error instanceof ApiError ? error.message : 'Не удалось выполнить операцию; панель повторит её';
    const blocked = [401, 403].includes(error.upstreamStatus);
    if (blocked || d.logs.at(-1)?.message !== message) {
      update(id, blocked ? { providerError: message, providerRetryAt: Date.now() + 5 * 60000 } : {},
        d.logs.at(-1)?.message === message ? undefined : message);
    }
  } finally { busy.delete(id); }
}

export async function reconcileDeployments() {
  await Promise.all(deployments.all()
    .filter(d => !['deleted', 'create_failed'].includes(d.status))
    .map(d => processDeployment(d.id)));
}

export function startWorker() {
  void reconcileDeployments();
  setInterval(() => void reconcileDeployments(), 15000).unref();
}

export async function logs(id) {
  let d = deploymentById(id);
  let consoleOutput = d.diagnostic || '';
  if (d.ip && d.keys) {
    try { consoleOutput = await remoteLogs(d); }
    catch (error) {
      d = deploymentById(id);
      const reason = { ECONNREFUSED: 'порт SSH пока закрыт', ETIMEDOUT: 'истекло время ожидания', EHOSTUNREACH: 'узел недоступен' }[error.code];
      consoleOutput = [d.diagnostic, `Журнал гостевой системы недоступен по SSH${reason ? `: ${reason}` : '.'}`].filter(Boolean).join('\n\n');
    }
  }
  return { events: d.logs, consoleOutput };
}
