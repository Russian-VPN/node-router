import {useEffect,useState} from 'react';
import {Action,api,date,Modal,useDialogs} from './ui.jsx';

const webNames=['Nginx','Caddy','Apache','Traefik','HAProxy'];
export const webServers=f=>[...new Set([...(f?.installed||[]),...(f?.services||[]).filter(n=>webNames.includes(n))])];
export const role=s=>s.protected?'Панель Remnawave':s.facts?.services.includes('Remnanode')?'VPN-нода':webServers(s.facts).length?'Веб-сервер':'Сервер';
const sitesOf=s=>s.facts?.sites||[];
const domainsOf=s=>[...new Set(sitesOf(s).map(x=>x.domain))];
function Chain({steps}) {
  return <div className="nr-chain">{steps.map(([name,detail,uncertain],i)=><div className={uncertain?'nr-hop guess':'nr-hop'} key={i}>
    <strong>{name}</strong><small>{detail}</small></div>)}</div>;
}

export function Network({servers,server,select}) {
  const panels=servers.filter(s=>s.protected);
  const nodes=servers.filter(s=>s.facts?.services.includes('Remnanode'));
  return <div className="nr-network"><div className="fleet-bar"><h2>Инфраструктура</h2><small>Серверов · {servers.length}</small></div>
    <div className="nr-machines">{servers.map(s=><button key={s.id} aria-pressed={s.id===server.id} onClick={()=>select(s.id)}>
      <span className="nr-machine-type">{role(s)}</span><strong>{s.name}</strong><small>{s.host}:{s.sshPort}</small><small>{webServers(s.facts).join(' · ') || s.host}　·　Доменов {domainsOf(s).length}</small>
    </button>)}</div>
    {panels.length>0 && nodes.length>0 && <div className="nr-control"><span>{panels.map(s=>s.name).join(', ')}</span><i/>Управление<i/><span>{nodes.map(s=>s.name).join(', ')}</span></div>}
    {panels.length>0 && nodes.length>0 && <small>Пунктир — возможная связь по ролям. Привязка нод в Remnawave не проверялась.</small>}
  </div>;
}

function destination(rule,server,servers) {
  if(!rule.target)return [rule.action,rule.action==='Сайт'?'Локальные файлы':'Правило HTTP'];
  const [host,port]=rule.target.split(':');
  const peer=servers.find(s=>s.host===host || sitesOf(s).some(site=>site.domain===host && site.dns));
  const local=['localhost','127.0.0.1'].includes(host);
  const container=server.facts.containers.find(c=>c[0]===host);
  const detail=peer ? 'Сервер · '+peer.name : container ? 'Docker · '+container[2] : local ? 'Этот сервер' : 'Адрес назначения';
  return [rule.target,detail,!(peer || container || (local && server.facts.ports.includes(+port)))];
}

export function Sites({server,servers=[]}) {
  const domains=domainsOf(server);
  const [chosen,choose]=useState('');
  const domain=domains.includes(chosen)?chosen:domains[0];
  const sites=sitesOf(server).filter(s=>s.domain===domain);
  const tls=sites.some(s=>s.tls || s.rules.some(r=>r.action==='Переход на HTTPS'));
  const entry=sites.find(s=>s.tls===tls && !s.local);
  const port=entry?.port || (tls?443:80);
  const url=(tls?'https://':'http://')+domain+(port===(tls?443:80)?'':':'+port);
  return <div className="route-box nr-sites">
    <div className="fleet-bar"><h2>Сайты и маршруты</h2><span className="route-mode">{webServers(server.facts).join(' · ') || 'Не определено'}</span></div>
    {!domain ? <p>Доменные имена в доступных конфигурациях не найдены.</p> : <>
    <div className="fleet-bar nr-domain"><select aria-label="Домен сайта" value={domain} onChange={e=>choose(e.target.value)}>
      {domains.map(d=><option key={d}>{d}</option>)}</select>
      <a href={url} target="_blank" rel="noopener noreferrer">Открыть сайт ↗</a></div>
    <small>{sites[0].dns===true?'DNS совпадает с адресом сервера':sites[0].dns===false?'DNS указывает на другой IP':'DNS не подтверждён'} · {sites[0].source} · По файлу конфигурации</small>
    {sites.map((site,i)=><div key={i} className="nr-site">
      <Chain steps={[[site.tls?'HTTPS':'HTTP',site.local?'Внешний вход не проверен':domain,site.local],
        ...(site.local?[[server.facts.signals.some(s=>s.endsWith('fallback'))?'Возможный Xray':'Вход неизвестен','TCP 443',true]]:[]),
        [site.kind,(site.local?'127.0.0.1:':':')+site.port,!server.facts.ports.includes(site.port)],
        ...(site.rules.length===1?[destination(site.rules[0],server,servers)]:[])]}/>
      {site.rules.length!==1 && site.rules.map((rule,j)=>{
        const [name,detail,uncertain]=destination(rule,server,servers);
        return <div key={j} className="nr-rule"><code>{rule.path}</code><span>{rule.action} →</span><b>{name}<small>{detail}{uncertain?' · не проверено':''}</small></b></div>;
      })}
      {!site.rules.length && <small>Обработчик запроса не определён</small>}
      <small>{site.local?'Локальный вход · ':''}{site.tls?'TLS':'HTTP'} · Версия файла {site.sha.slice(0,10)}</small>
    </div>)}
    </>}
  </div>;
}

function Impact({config,servers}) {
  if(!config)return <small>Управляемый файл отсутствует</small>;
  const domain=config.match(/server_name ([^;]+);/)?.[1];
  if(!domain)return <small>Параметры сжатия gzip. Правил маршрутизации в этом файле нет.</small>;
  const target=config.match(/proxy_pass http:\/\/([^;]+);/)?.[1];
  const peer=target && servers.find(s=>s.host===target.split(':')[0] || sitesOf(s).some(site=>site.domain===target.split(':')[0] && site.dns));
  return <Chain steps={[[domain,'HTTP · 80'],['Nginx',target?'Прокси':'Перенаправление 301'],
    target?[target,peer?.name || 'Приложение',!peer]:[domain,'HTTPS · 443',true]]}/>;
}

const outcomes={applied:'Применено',restored:'Возвращена предыдущая версия',conflict:'Файл изменён вне панели',unknown:'Проверьте сервер',blocked:'Заблокировано',running:'Выполняется',unchanged:'Без изменений'};
const empty={kind:'redirect',domain:'',target:'',name:''};
export function Automation({server,servers,reload}) {
  const [form,set]=useState(empty);
  const [ids,mark]=useState([server.id]);
  const [templates,save]=useState([]);
  const [plan,preview]=useState(null);
  const [versions,history]=useState([]);
  const [msg,say]=useState('');
  const {ask}=useDialogs();
  const eligible=servers.filter(s=>!s.protected&&!s.readOnly&&!s.error&&s.facts?.units.some(u=>u[0]==='nginx.service'&&u[2]==='active'));
  const load=()=>api('/servers/'+server.id+'/versions').then(history);
  useEffect(()=>{api('/automation/templates').then(save).catch(e=>say(e.message));load().catch(e=>say(e.message))},[server.id]);
  const field=k=>({value:form[k],onChange:e=>set({...form,[k]:e.target.value})});
  const review=async body=>preview(await api('/automation/preview','POST',body));
  const latest=versions.find(v=>v.status==='applied');
  return <div className="stack">
    <h2>Конфигурации Nginx</h2>
    <p>Шаблон заменяет только файл <code>90-node-router.conf</code> в conf.d. Требуются права root. Перед перезагрузкой настроек выполняется проверка Nginx.</p>
    {eligible.some(s=>s.id===server.id)?<>
      <label>Сохранённые шаблоны<select value="" onChange={e=>set(templates[+e.target.value])}><option value="" disabled>Выберите шаблон</option>{templates.map((t,i)=><option key={t.name} value={i}>{t.name}</option>)}</select></label>
      <label>Действие<select {...field('kind')}><option value="redirect">Перенаправление HTTP → HTTPS</option><option value="proxy">HTTP → приложение</option><option value="gzip">Параметры сжатия gzip</option></select></label>
      {form.kind!=='gzip'&&<label>Новый домен<input {...field('domain')} placeholder="app.example.org"/></label>}
      {form.kind==='proxy'&&<label>Адрес приложения<input {...field('target')} placeholder="127.0.0.1:8080"/></label>}
      <label>Название шаблона<input {...field('name')} maxLength="80"/></label>
      <Action onClick={async()=>{if(templates.some(t=>t.name===form.name.trim())&&!await ask('Заменить сохранённый шаблон?'))return; save(await api('/automation/templates','POST',form));say('Шаблон сохранён в панели')}}>Сохранить шаблон</Action>
      <b>Серверы для применения</b>
      {eligible.map(s=><label className="check" key={s.id}><input type="checkbox" checked={ids.includes(s.id)} onChange={e=>mark(e.target.checked?[...ids,s.id]:ids.filter(id=>id!==s.id))}/>{s.name} · {s.host}</label>)}
      <small>Сервер панели и подключения только для чтения исключены. При первой ошибке выполнение остановится.</small>
      <Action className="primary" disabled={!ids.length} onClick={()=>review({...form,ids})}>Предпросмотр изменений · {ids.length}</Action>
    </>:<p>Для применения нужен доступный сервер с системным Nginx и разрешением на изменения.</p>}
    {msg&&<p role="status">{msg}</p>}
    <h2>Версии и операции</h2>
    {!versions.length&&<small>Изменений управляемого файла пока нет.</small>}
    {versions.map(v=><details key={v.id}><summary>{date(v.created)} · {v.operation==='rollback'?'Откат':'Применение'} · {outcomes[v.status]}</summary>
      <small>{v.actor}</small><b>До</b><pre>{v.before??'Файл отсутствовал'}</pre><b>После</b><pre>{v.after??'Удаление файла'}</pre>
      {latest?.id===v.id && <Action onClick={()=>review({ids:[server.id],rollback:v.id})}>Предпросмотр отката</Action>}</details>)}
    {plan&&<Modal title="Предпросмотр изменений" close={()=>preview(null)} wide>
      {plan.entries.map(e=><div key={e.id}><h2>{e.name}</h2><div className="stack nr-impact"><b>До</b><Impact config={e.before} servers={servers}/><b>После</b><Impact config={e.after} servers={servers}/></div><pre className="nr-diff">{e.diff||'Без изменений'}</pre></div>)}
      <Action className="primary" disabled={!plan.entries.some(e=>e.diff)} onClick={async()=>{
        if(!await ask('Записать файл и перечитать конфигурацию Nginx на выбранных серверах? '+plan.entries.map(e=>e.name).join(', ')))return;
        const result=await api('/automation/apply','POST',{token:plan.token,confirm:true});
        say(plan.entries.map(e=>e.name+' — '+(outcomes[result.find(r=>r.id===e.id)?.status]||'Пропущено')).join(' · '));
        preview(null);await reload();await load();
      }}>Применить после подтверждения</Action>
    </Modal>}
  </div>;
}
