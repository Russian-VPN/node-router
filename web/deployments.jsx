import { useEffect, useState } from 'react';
import { Action, Badge, Card, ConsoleLink, Flag, Form, Modal, NodeStatus, PageTemplates, Submit, api, date, enc, money, nodeHealthState, size, useDialogs } from './ui.jsx';

const states = { queued:'В очереди', creating:'Создаётся', awaiting_dns:'Ожидает DNS', provisioning:'Установка', switching:'Смена модели', ready:'Готова', deleting:'Выключается', deleted:'Выключена', delete_failed:'Ошибка удаления', create_failed:'Ошибка создания', provision_failed:'Ошибка установки' };
const nodeStates = { ...states, pending: 'В очереди', installing: 'Установка', error: 'Ошибка', disabled: 'Синхронизация выключена', prepared: 'Подготовлена' };
const serviceNames = { cdn: 'HAProxy / CDN', remna: 'Remnawave' };
const canDiagnoseNode = node => Boolean(node.host) && !['awaiting_dns', 'pending', 'installing'].includes(node.status);

function Catalog({ source, model, setModel }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [family, setFamily] = useState('');
  const [tags, setTags] = useState([]);
  const [files, setFiles] = useState([]);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  async function search() {
    setError('');
    setResults(await api(`/models/${source}?q=${enc(query.trim())}`));
  }
  async function selectFamily(value) {
    setFamily(value);
    setModel({ ...model, name: value });
    setTags(value ? await api(`/models/ollama?model=${enc(value)}`) : []);
  }
  async function loadFiles(repo) {
    if (!repo.trim()) throw new Error('Укажите репозиторий');
    setFiles(await api(`/models/hf/files?repo=${enc(repo.trim())}`));
  }
  return <div className="stack">
    <div className="inline"><label>Поиск {source === 'hf' ? 'Hugging Face' : 'Ollama'}<input value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); search().catch(failure => setError(failure.message)); } }} /></label><Action onClick={search} onError={setError}>Найти</Action></div>
    {source === 'ollama' ? <>
      <div className="cols"><label>Модель<select value={family} onChange={e => selectFamily(e.target.value).catch(failure => setError(failure.message))}><option value="">Выберите модель</option>{results.map(name => <option key={name}>{name}</option>)}</select></label><label>Тег<select value={tags.includes(model.name) ? model.name : ''} onChange={e => setModel({ ...model, name:e.target.value })}><option value="">Выберите тег</option>{tags.map(name => <option key={name}>{name}</option>)}</select></label></div>
      <label>Имя модели<input required value={model.name || ''} placeholder="qwen2.5:7b" onChange={e => setModel({ ...model, name:e.target.value })} /></label>
    </> : <>
      <label>Результаты<select value={results.some(r => r.id === model.repo) ? model.repo : ''} onChange={e => {
        const repo = e.target.value;
        setModel({ ...model, repo, file:'' });
        setFiles([]);
        if (repo) loadFiles(repo).catch(failure => setError(failure.message));
      }}><option value="">Выберите репозиторий</option>{results.map(item => <option key={item.id} value={item.id}>{item.id}{item.gated || item.private ? ' · нужен доступ' : ''}</option>)}</select></label>
      <div className="inline"><label>Репозиторий<input required value={model.repo || ''} onChange={e => { setFiles([]); setModel({ ...model, repo:e.target.value, file:'' }); }} /></label><Action onClick={() => loadFiles(model.repo || '')} onError={setError}>Загрузить файлы</Action></div>
      <label>Фильтр GGUF<input value={filter} onChange={e => setFilter(e.target.value)} placeholder="Q4_K_M" /></label>
      <label>GGUF-файл<select required value={model.file || ''} onChange={e => setModel({ ...model, file:e.target.value })}><option value="">Выберите файл</option>{files.filter(file => file.name === model.file || file.name.toLowerCase().includes(filter.toLowerCase())).map(file => <option key={file.name} value={file.name}>{file.name} · {size(file.bytes)}</option>)}</select></label>
    </>}
       {error && <p className="bad" role="alert">{error}</p>}
  </div>;
}

export function DeploymentEditor({ account: initialAccount, target, close, onSaved }) {
  const { ask } = useDialogs();
  const [draft] = useState(() => {
    if (target) return {};
    try { return JSON.parse(sessionStorage.getItem('node-router-deployment-draft')) || {}; }
    catch { return {}; }
  });
  const restoreLocation = !initialAccount || initialAccount === draft.account;
  const [accounts, setAccounts] = useState([]);
  const [account, setAccount] = useState(initialAccount || (restoreLocation && draft.account) || '');
  const [type, setType] = useState(draft.type || 'gpu');
  const selectedAccount = accounts.find(a => a.id === account);
  const cpuOnly = selectedAccount?.supportsGpu === false;
  const deploymentType = target ? 'gpu' : cpuOnly && type === 'gpu' ? 'remna' : type;
  const [catalog, setCatalog] = useState({ plans:[], regions:[] });
  const [available, setAvailable] = useState([]);
  const [country, setCountry] = useState((restoreLocation && draft.country) || '');
  const [region, setRegion] = useState((restoreLocation && draft.region) || '');
  const [plan, setPlan] = useState((restoreLocation && draft.plan) || '');
  const [model, setModel] = useState(draft.model || { source:'ollama', name:'' });
  const [context, setContext] = useState(draft.context || 'auto');
  const [serviceDraft, setServiceDraft] = useState(draft.service || {});
  const [checked, setChecked] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!target) sessionStorage.setItem('node-router-deployment-draft', JSON.stringify({ account, type, country, region, plan, model, context, service: serviceDraft }));
  }, [target, account, type, country, region, plan, model, context, serviceDraft]);
  useEffect(() => {
    if (target) return;
    let current = true;
    api('/accounts').then(data => {
      if (!current) return;
      const list = data;
      setAccounts(list);
      if (list.length === 1) setAccount(list[0].id);
      if (draft.account && !initialAccount && !list.some(a => a.id === draft.account)) {
        if (list.length !== 1) setAccount('');
        resetLocations();
      }
    }).catch(failure => { if (current) setError(failure.message); });
    return () => { current = false; };
  }, [target]);
  useEffect(() => {
    if (!selectedAccount || target) return;
    let current = true;
    setError('');
    setLoading(true);
    api(`/accounts/${enc(account)}/${deploymentType === 'gpu' ? 'plans' : 'compute-plans'}`).then(data => {
      if (current) setCatalog(data);
    }).catch(failure => { if (current) setError(failure.message); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [account, selectedAccount, deploymentType, target]);
  useEffect(() => {
    if (!region || !account || target) return;
    let current = true;
    api(`/accounts/${enc(account)}/regions/${enc(region)}/availability`).then(data => {
      if (current) setAvailable(data.availablePlans);
    }).catch(failure => { if (current) setError(failure.message); });
    return () => { current = false; };
  }, [account, region, target]);
  const input = { accountId:target?.accountId || account, deploymentType, region:target?.region || region, plan:target?.plan || plan,
    model: Object.fromEntries(Object.entries(model).map(([key, value]) => [key, value.trim()])), context: context === 'auto' ? context : Number(context) };
  const signature = JSON.stringify(input);
  const fit = checked?.signature === signature ? checked.fit : null;
  const needsApproval = fit && (fit.status !== 'likely' || fit.context?.warning);
  async function check() {
    if (!input.accountId || !input.region || !input.plan) throw new Error('Выберите аккаунт, регион и тариф');
    const result = await api('/deployments/check', 'POST', input);
    setChecked({ signature, fit:result });
    return result;
  }
  async function save(values, fields) {
    const confirmFit = fields.has('confirmFit');
    if (deploymentType === 'gpu') {
      const result = fit || await check();
      if ((result.status !== 'likely' || result.context?.warning) && !confirmFit) throw new Error('Подтвердите предупреждение о совместимости');
    }
    if (target) {
      await api(`/deployments/${enc(target.id)}/model`, 'POST', { model:input.model, context:input.context, confirmFit });
    } else {
      if (!await ask('Создать платный инстанс на выбранном аккаунте?')) return;
      await api('/deployments', 'POST', { ...input, confirmFit, confirmPaid:true,
        ...(deploymentType === 'cdn' ? { cdn:{ domain:values.domain.trim(), listenPort:Number(values.listenPort) } } : {}),
         ...(deploymentType === 'remna' ? { remna: { name: values.name, secretKey: values.secretKey.trim(), nodePort: Number(values.nodePort),
           mode: values.remnaMode, domain: values.remnaDomain, wsPath: values.wsPath, template: values.template,
           runContainer: fields.has('runContainer'), protectSsh: fields.has('protectSsh'), optimizeTcp: fields.has('optimizeTcp') } } : {}) });
      sessionStorage.removeItem('node-router-deployment-draft');
    }
    close();
    await onSaved();
  }
  const locations = new Set(catalog.plans.flatMap(p => p.locations || []));
  const countries = [...new Set(catalog.regions.filter(r => locations.has(r.id)).map(r => r.country))].sort();
  const countryNames = new Intl.DisplayNames(['ru'], { type:'region' });
  function resetLocations() { setCountry(''); setRegion(''); setPlan(''); setCatalog({ plans:[], regions:[] }); setAvailable([]); }
  function saveServiceField(event) {
    const { name, value, type: fieldType, checked } = event.target;
    if (!['name', 'nodePort', 'remnaMode', 'remnaDomain', 'wsPath', 'template', 'protectSsh', 'optimizeTcp', 'runContainer', 'domain', 'listenPort'].includes(name)) return;
    setServiceDraft(previous => ({ ...previous, [name]: fieldType === 'checkbox' ? checked : value }));
  }
  return <Modal title={target ? 'Сменить модель' : 'Развернуть ноду'} close={close}>
    <Form onSave={save} onChange={saveServiceField}>
      {target ? <p>Текущая модель: {target.model}. Во время установки API недоступен; адрес и ключ сохранятся.</p> : <>
        <label>Аккаунт<select required value={account} onChange={e => { resetLocations(); setAccount(e.target.value); }}><option value="">Выберите аккаунт</option>{accounts.map(a => <option key={a.id} value={a.id}>{a.name} · {a.providerLabel}</option>)}</select></label>
        <label>Тип развёртывания<select value={deploymentType} onChange={e => { resetLocations(); setType(e.target.value); }}>{!cpuOnly && <option value="gpu">GPU-инстанс</option>}<option value="cdn">HAProxy / CDN</option><option value="remna">Remnawave</option></select></label>
        <div className="cols"><label>Страна<select required value={country} onChange={e => { setCountry(e.target.value); setRegion(''); setPlan(''); setAvailable([]); }}><option value="">{loading ? 'Загрузка…' : 'Выберите страну'}</option>{countries.map(code => <option key={code} value={code}>{code ? countryNames.of(code) : 'Не указана'}</option>)}</select></label>
          <label>Дата-центр<select required value={region} onChange={e => { setRegion(e.target.value); setPlan(''); setAvailable([]); }}><option value="">Выберите дата-центр</option>{catalog.regions.filter(r => r.country === country && locations.has(r.id)).map(r => <option key={r.id} value={r.id}>{r.city} ({r.id})</option>)}</select></label></div>
        <label>{deploymentType === 'gpu' ? 'Тариф GPU' : 'Тариф CPU'}<select required value={plan} onChange={e => setPlan(e.target.value)}><option value="">Выберите тариф</option>{catalog.plans.filter(p => p.locations?.includes(region) && available.includes(p.id)).map(p => {
          const hourly = p.location_cost?.[region]?.hourly_cost ?? p.hourly_cost;
          const monthly = p.location_cost?.[region]?.monthly_cost ?? p.monthly_cost;
          return <option key={p.id} value={p.id}>{p.gpu_type || p.label || p.id} · {p.ram / 1024} ГБ RAM · {hourly ? `${money(hourly, 4)}/ч` : `${money(monthly)}/мес`}</option>;
        })}</select></label>
      </>}
      {deploymentType === 'remna' ? <RemnaDeploymentFields draft={serviceDraft} /> : deploymentType === 'cdn' ? <div className="cols"><label>Домен заглушки<input name="domain" defaultValue={serviceDraft.domain} required placeholder="edge.example.com" /></label><label>Порт HAProxy<input name="listenPort" type="number" defaultValue={serviceDraft.listenPort ?? 443} min="1" max="65535" required /></label></div> : <>
        <label>Источник модели<select value={model.source} onChange={e => setModel({ source:e.target.value })}><option value="ollama">Ollama</option><option value="hf">Hugging Face · GGUF</option></select></label>
        <Catalog key={model.source} source={model.source} model={model} setModel={setModel} />
        <label>Размер контекста<select value={context} onChange={e => setContext(e.target.value)}><option value="auto">Авто по VRAM</option>{[2048,4096,8192,16384,32768].map(n => <option key={n} value={n}>{n.toLocaleString('ru-RU')} токенов</option>)}</select></label>
        <Action onClick={check} onError={setError}>Проверить совместимость</Action>
        {fit && <p className="notice">{fit.reason} VRAM: {fit.vram ?? '—'} / нужно ≈ {fit.required ?? '—'} ГБ. Диск: {fit.disk ?? '—'} / нужно ≈ {fit.diskRequired ?? '—'} ГБ. Контекст: {fit.context?.tokens}. {fit.context?.warning}</p>}
        {needsApproval && <label key={signature} className="check"><input type="checkbox" name="confirmFit" required /> Продолжить с предупреждением</label>}
      </>}
      {error && <p className="bad" role="alert">{error}</p>}
       {deploymentType === 'remna' && <p className="meta">После создания VPS панель покажет его IP и дождётся проверки DNS. Провайдер тарифицирует сервер и во время ожидания.</p>}
       <Submit>{target ? 'Установить модель' : 'Запустить'}</Submit>
    </Form>
  </Modal>;
}

export function RemnaDeploymentFields({ draft = {} }) {
  const [mode, setMode] = useState(draft.remnaMode ?? 'self-sni');
  const [transportPort, setTransportPort] = useState(null);
  useEffect(() => {
    let active = true;
    api('/remnawave/settings/firewall').then(settings => {
      if (active) setTransportPort(settings.transportPort);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  return <>
    <p>IPv4 управляющей панели задаётся в «Настройки → Remnawave firewall».</p>
    <label>Название<input name="name" defaultValue={draft.name} maxLength="120" required /></label>
    <div className="cols">
      <label>Тип установки<select name="remnaMode" value={mode} onChange={event => setMode(event.target.value)}>
        <option value="self-sni">Self-SNI</option><option value="websocket">WebSocket</option>
      </select></label>
      <label>Порт управления<input name="nodePort" type="number" defaultValue={draft.nodePort ?? 2222} min="1" max="65535" required /></label>
    </div>
    <label>Домен ноды<input name="remnaDomain" defaultValue={draft.remnaDomain} placeholder="node.example.com" required /></label>
    <p className="meta">Для выпуска сертификата направьте домен на ноду и откройте входящий TCP-порт 80.</p>
    {mode === 'websocket' ? <>
      <label>Путь WebSocket<input name="wsPath" defaultValue={draft.wsPath ?? '/ws'} pattern="/[A-Za-z0-9_\-]{1,100}" required /></label>
      <p className="meta">Caddy принимает HTTPS на 443 и направляет WebSocket на локальный порт{transportPort ? ` ${transportPort}` : ' из общих настроек'}. Настройте тот же порт и путь во входящем подключении Xray.</p>
    </> : <p className="meta">Укажите в профиле Xray Target {transportPort ? `127.0.0.1:${transportPort}` : 'с портом из общих настроек'}, домен ноды как SNI и xver 1.</p>}
    <PageTemplates value={draft.template} includeStatus />
    <label>SECRET_KEY Remnawave<input name="secretKey" type="password" autoComplete="new-password" required /></label>
    <label className="check"><input name="protectSsh" type="checkbox" defaultChecked={draft.protectSsh ?? false} /> Включить Fail2ban для SSH</label>
    <label className="check"><input name="optimizeTcp" type="checkbox" defaultChecked={draft.optimizeTcp ?? false} /> Включить BBR, если доступен в ядре</label>
    <label className="check"><input name="runContainer" type="checkbox" defaultChecked={draft.runContainer ?? true} /> Запустить ноду и страницу после установки</label>
  </>;
}

export function Deployments({ data, nodes, refresh, add, changeModel, editNote, showDetails, openCdn, openRemna, openDiagnostics }) {
  const { ask } = useDialogs();
  const withNodeHealth = d => d.status === 'ready' && d.node
    ? { ...d, status: d.node.status, step: d.node.step, stage: d.node.stage, stopped: d.node.stopped }
    : d;
  const healthStates = [...nodes, ...data.map(withNodeHealth)].map(nodeHealthState);
  const run = async (path, method, question) => {
    if (question && !await ask(question)) return;
    await api(path, method);
    await refresh();
  };
  return <section className="page">
    <header><div><div className="eyebrow">РАБОЧАЯ ОБЛАСТЬ</div><h1>Развёртывания</h1></div><Action className="primary" onClick={() => add()}>+ Развернуть ноду</Action></header>
    <div className="metrics node-metrics">
      {[['online', 'Ноды онлайн'], ['offline', 'Ноды офлайн'], ['error', 'С ошибкой'], ['working', 'В процессе']].map(([state, label]) =>
        <div key={state} className={`node-${state}`}><span>{label}</span><strong>{healthStates.filter(value => value === state).length}</strong></div>)}
    </div>
    <div className="section-heading"><h2>Все ноды</h2><Action onClick={refresh}>Обновить</Action></div>
    <div className="stack">{nodes.map(node => <Card key={`${node.kind}:${node.id}`} className={`node-card node-${nodeHealthState(node)}`}>
      <div className="node-card-heading"><h2>{node.name}</h2><NodeStatus node={node} label={nodeStates[node.status] || node.status} /></div>
      <div className="row meta"><Badge>{node.deploymentId ? 'Развёрнута через сервис' : 'Добавлена вручную'}</Badge><span>{serviceNames[node.kind]} · {node.host}</span></div>
      {node.step && <p>{node.step}</p>}
      {node.kind === 'remna' && node.status === 'awaiting_dns' && <DomainCheck node={node} reload={refresh} />}
      <div className="row deployment-actions">
        <Action disabled={!canDiagnoseNode(node) || Boolean(node.deploymentId)} onClick={() => openDiagnostics(node.kind, node.id, node.name)}>Диагностика</Action>
        <Action onClick={node.kind === 'cdn' ? openCdn : openRemna}>{node.kind === 'cdn' ? 'Серверы / CDN' : 'Remnawave'}</Action>
      </div>
    </Card>)}</div>
    <div className="stack">{data.length ? data.map(d => {
      const path = `/deployments/${enc(d.id)}`;
      const stopped = ['deleted', 'create_failed'].includes(d.status);
      const stage = d.status === 'switching' ? d.modelChangeStage ?? 0 : d.progress?.stage ?? 0;
      const service = { cdn: 'HAProxy', remna: 'Remnawave' }[d.deploymentType] || 'GPU и Ollama';
      const diagnostic = !d.deleteRequested && !stopped && d.status !== 'deleting' && (
        d.node ? canDiagnoseNode(d.node) && d.node : d.status === 'ready' && d.ip && { kind: 'deployment', id: d.id, name: d.model }
      );
      const phases = d.status === 'switching' ? ['Подготовка','Установка модели','Готово'] : ['Сервер', d.status === 'awaiting_dns' ? 'DNS' : service,'Подготовка сервиса','Готово'];
      const statusNode = withNodeHealth(d);
      return <Card key={d.id} className={`node-card node-${nodeHealthState(statusNode)}`}>
        <div className="node-card-heading"><h2>{d.model}</h2><NodeStatus node={statusNode} label={nodeStates[statusNode.status] || statusNode.status} /></div>
        <div className="row meta">
          <Badge>Развёрнута через сервис</Badge>
          <Flag country={d.location?.country} />
          <span>{[d.accountName, { vultr: 'Vultr', linode: 'Linode' }[d.accountProvider], d.region, d.ip].filter(Boolean).join(' · ')}</span>
        </div>
        <p>{d.step}{d.pendingModel ? `: ${d.pendingModel}` : ''}{d.expiresAt ? ` · До автоудаления: ${Math.max(0, Math.ceil((d.expiresAt - Date.now()) / 60000))} мин` : ''}</p>
        {d.providerError && <p className="bad">{d.providerError}</p>}
        {d.status === 'awaiting_dns' && !d.deleteRequested && d.node && <DomainCheck node={d.node} reload={refresh} />}
        {!stopped && !['deleting', 'delete_failed', 'provision_failed'].includes(d.status) && <div className="installation"><div className="progress" role="progressbar" aria-label="Этап установки" aria-valuemin={0} aria-valuemax={phases.length} aria-valuenow={stage}>
          {phases.map((label, i) => <span key={label} className={i < stage ? 'done' : i === stage ? 'current' : ''} />)}</div><div className={`progress-labels ${phases.length === 3 ? 'three' : ''}`}>{phases.map(label => <span key={label}>{label}</span>)}</div></div>}
        {d.note && <p className="instance-note">{d.note}</p>}
        <div className="row deployment-actions">
           {d.instanceId && !stopped && <ConsoleLink account={d.accountId} instance={d.instanceId} provider={d.accountProvider} />}
          {diagnostic && <Action onClick={() => openDiagnostics(diagnostic.kind, diagnostic.id, diagnostic.name)}>Диагностика</Action>}
          <Action onClick={() => editNote(`${path}/note`, d.note, refresh)}>{d.note ? 'Изменить заметку' : 'Добавить заметку'}</Action>
          <Action onClick={async () => { const logs = await api(`${path}/logs`); showDetails('Журнал развёртывания', <><pre>{logs.events.map(event => `${date(event.time)} · ${event.message}`).join('\n') || 'Нет событий'}</pre><pre>{logs.consoleOutput || 'Нет журнала сервера'}</pre></>); }}>Логи</Action>
          {d.status === 'ready' && !['cdn', 'remna'].includes(d.deploymentType) && <><Action onClick={async () => showDetails('URL и ключ API', <Access data={await api(`${path}/access`)} />)}>URL и ключ API</Action><Action onClick={() => changeModel(d)}>Сменить модель</Action></>}
          {d.deploymentType === 'cdn' && d.instanceId && !stopped && <Action onClick={openCdn}>Серверы / CDN</Action>}
          {d.deploymentType === 'remna' && d.instanceId && !stopped && <Action onClick={openRemna}>Remnawave</Action>}
          {stopped ? <><Action onClick={() => run(`${path}/restart`, 'POST', 'Создать платный инстанс с сохранёнными настройками?')}>Запустить снова</Action><Action className="danger" onClick={() => run(`${path}/permanent`, 'DELETE', 'Удалить настройки, заметку и историю ноды насовсем?')}>Удалить насовсем</Action></> : !d.deleteRequested && !['switching','deleting'].includes(d.status) && <Action className="danger" onClick={() => run(path, 'DELETE', 'Удалить сервер у провайдера? Данные на диске будут потеряны.')}>{d.status === 'delete_failed' ? 'Повторить удаление' : 'Выключить'}</Action>}
        </div>
      </Card>;
    }) : !nodes.length && <p className="empty">Нет добавленных или развёрнутых нод.</p>}</div>
  </section>;
}

export function DomainCheck({ node, reload }) {
  return <div className="stack">
    <p className="meta">Направьте A-запись <code>{node.domain}</code> на <code>{node.host}</code>. Установка начнётся после проверки.</p>
    {node.dnsError && <p className="bad" role="alert">{node.dnsError}</p>}
    <Action onClick={async () => {
      await api(`/remnawave/nodes/${enc(node.id)}/verify-domain`, 'POST');
      await reload();
    }}>Проверить привязку домена</Action>
  </div>;
}

function Access({ data }) {
  const fields = [['Ollama: чат', data.chat], ['Ollama: генерация', data.generate], ['Ollama: эмбеддинги', data.embed],
    ['OpenAI-совместимый Base URL', data.openaiBase], ['Bearer-ключ', data.key], ['Имя модели', data.model], ['Контекст модели (токенов)', data.context ?? 'Не задан в панели']];
  return <>{fields.map(([label, value]) => <label key={label}>{label}<input value={value} readOnly onFocus={event => event.target.select()} /></label>)}
    <p>Для вызова модели отправьте POST с JSON и Bearer-ключом.</p>
    <pre>{`curl --max-time 300 -X POST '${data.generate}' -H 'Authorization: Bearer ${data.key}' -H 'Content-Type: application/json' -d '{"prompt":"Hello","stream":false}'`}</pre>
  </>;
}
