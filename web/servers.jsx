import { useEffect, useState } from 'react';
import { Action, Form, Modal, SshFields, Submit, api, date, useDialogs, withFingerprint } from './ui.jsx';
import { Network, Sites, Automation, role } from './infrastructure.jsx';
import { traffic } from './traffic.js';

const names = {cdn:'HAProxy', remna:'Remnanode', deployments:'Облачный инстанс'};
const examples = [
  ['WebSocket','Caddy ws 9000',['Caddy','Remnanode','Docker']],
  ['Self-SNI','Nginx fallback',['Nginx','Remnanode','Docker']],
  ['HAProxy','HAProxy sni vpn.example.org 192.0.2.40:443',['HAProxy','Caddy','Docker']],
  ['Чистая ОС',null,[]],
].map(([name,signal,services],i)=>({name,id:'example'+i,host:'192.0.2.'+(10+i),sshPort:22,demo:true,
  facts:{os:'Ubuntu 24.04',cpu:2,ram:4096,disks:[['/',62914560,9200000]],ports:i===3?[22]:[22,443,9000],
    services,signals:signal?[signal]:[],units:[],containers:[],unavailable:[]}}));

function Flow({server}) {
  const paths = traffic(server);
  const [index, set] = useState(0);
  const path = paths[index] || paths[0];
  return <div className="route-box">
    <div className="fleet-bar"><h2>Путь VPN-трафика</h2>
      {paths.length === 1 ? <span className="route-mode">{path.mode}</span> :
        <select aria-label="Маршрут" value={index} onChange={e=>set(+e.target.value)}>{paths.map((p,i)=><option key={i} value={i}>{p.label || p.mode} · {i+1}</option>)}</select>}
    </div>
    <div className="flow-map">{path.nodes.map(([title,sub,unknown],i)=>
      <div className={'flow-stop'+(unknown?' uncertain':'')} key={i}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d={i===0?'M6 3h12v18H6z M10 18h4':title==='Выход'?'M3 12h18 M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18 M12 3q-9 9 0 18q9-9 0-18':'M3 4h18v6H3z M3 14h18v6H3z M6 7h2 M6 17h2'}/>
        </svg><strong>{title}</strong><small>{sub}</small>
      </div>)}</div>
    <div className="route-caption">Пунктиром отмечены неподтверждённые участки</div>
    <p>{path.note}</p>{path.extra && <p>{path.extra}</p>}
    {(server.facts?.services.includes('Remnanode') || server.managed?.some(n=>n.kind==='remna')) &&
      <div className="control-path">Управление　·　Панель Remnawave → Remnanode <small>отдельно от VPN</small></div>}
  </div>;
}

function Labels({server}) {
  return <><label>Название<input name="name" required maxLength="120" defaultValue={server?.name} placeholder="ams-edge-01"/></label>
    <label className="check"><input type="checkbox" name="readOnly" defaultChecked={server?.readOnly !== false}/> Только чтение · запретить установку через это подключение</label></>;
}

const gb = kb => (+kb/1048576).toFixed(1)+' ГБ';
function Facts({f}) {
  if (!f) return <p>Снимок ещё не получен.</p>;
  return <div className="fleet-grid">
    {[['Система',f.os],['Процессор',f.cpu && f.cpu+' vCPU'],['Память',f.ram && gb(f.ram*1024)],
      ['Диски · занято',f.disks.map(([path,total,used])=>path+' '+gb(used)+' из '+gb(total)).join(' · ')],
      ['TCP-порты',f.ports.join(', ') || 'Нет данных']].map(([k,v])=><div key={k}><small>{k}</small><b>{v || 'Нет данных'}</b></div>)}
  </div>;
}

function Services({f}) {
  return <div className="stack">{[['Docker','docker',f.containers],['systemd','units',f.units]].map(([title,k,items])=>
    <details key={k} open={k==='docker'}><summary>{title} · {f.unavailable.includes(k)?'нет доступа или не установлен':items.length}</summary>
      {items.map((item,i)=><div className="service-line" key={i}><b>{item[0]}</b><span>{item.slice(1).join(' · ')}</span></div>)}
    </details>)}</div>;
}

function History({server}) {
  const [rows,set] = useState([]);
  const [error,fail] = useState('');
  useEffect(()=>{api('/servers/'+server.id+'/history').then(set).catch(e=>fail(e.message));},[server.id,server.captured]);
  return <div className="stack">{error || rows.map((item,i)=><details key={i}><summary>{date(item.created)}</summary>
    <Facts f={item.facts}/><Sites server={{facts:item.facts}}/>{item.facts.signals.length>0 && <Flow server={{facts:item.facts}}/>}<Services f={item.facts}/></details>)}</div>;
}

function Summary({server, servers, navigate, open, reload}) {
  const [tab,set] = useState('Обзор');
  const {facts:f,managed=[],demo,legacy} = server;
  return <article className="fleet-detail">
    <div className="fleet-bar"><div><h2>{server.name}</h2><small>{demo?'Демонстрационный пример':legacy?'Управляется панелью':((server.readOnly?'Только чтение · ':'')+'Снимок · '+date(server.captured))}</small></div>
      {!demo && <div className="row">{legacy ? <button onClick={()=>open('add')}>Подключить SSH</button> : <>
        <Action onClick={async()=>{await api('/servers/'+server.id+'/refresh','POST');await reload()}}>Опросить</Action>
        {server.protected?<span className="route-mode">Панель защищена</span>:<button onClick={()=>open('edit')}>Изменить</button>}</>}</div>}</div>
    {server.error && <p role="alert" className="bad">{server.error} Последняя попытка {date(server.checked)}. Показан предыдущий снимок.</p>}
    {!demo && !legacy && <div className="fleet-tabs">{['Обзор','Сервисы','Диагностика','История',...(!server.protected?['Конфигурации','Настройка']:[])].map(t=>
      <button key={t} aria-pressed={tab===t} onClick={()=>set(t)}>{t}</button>)}</div>}
    {tab==='Обзор' && <>
      {!demo && f && <Sites server={server} servers={servers}/>}
      {(demo || f?.services.includes('Remnanode') || f?.signals.length>0 || managed.some(n=>n.kind!=='deployments')) && <Flow server={server}/>}
      <div className="row">{f?.services.map(s=><span className="fleet-chip" key={s}>{s}</span>)}
</div>
      <Facts f={f}/>
      {f?.unavailable.length>0 && <small>Неполный снимок · не удалось прочитать {f.unavailable.join(', ')}</small>}
    </>}
    {tab==='Сервисы' && <Services f={f}/>}
    {tab==='Диагностика' && <><Facts f={f}/><p>Обнаруженные признаки маршрутизации</p><code>{f.signals.join(' · ') || 'Нет данных'}</code>
      <p>Недоступные проверки · {f.unavailable.join(', ') || 'нет'}</p></>}
    {tab==='Конфигурации' && !server.protected && <Automation server={server} servers={servers} reload={reload}/>}
    {tab==='История' && <History server={server}/>}
    {tab==='Настройка' && !server.protected && server.readOnly && <><p>Установка отключена. Чтобы разрешить настройку сервисов, измените режим подключения.</p><button onClick={()=>open('edit')}>Изменить режим доступа</button></>}
    {tab==='Настройка' && !server.readOnly && <><h2>Настроить сервис</h2><p>Установка требует Ubuntu 24.04 и прав root или sudo. Перед изменениями потребуется подтверждение.</p>
      {['remna','cdn'].filter(k=>!managed.some(n=>n.kind===k)).map(k=>
        <button key={k} onClick={()=>navigate(k,server)}>Настроить {names[k]} →</button>)}</>}
    {!demo && managed.map(n=><button key={n.kind} onClick={()=>navigate(n.kind)}>{names[n.kind]} · {n.status} →</button>)}
  </article>;
}

export function Servers({navigate, selected, select}) {
  const [items,put] = useState(null);
  const [query,search] = useState('');
  const [demo,preview] = useState(false);
  const [modal,open] = useState('');
  const [error,fail] = useState('');
  const {ask} = useDialogs();
  async function load(){try{put(await api('/servers'));fail('')}catch(e){fail(e.message)}}
  useEffect(()=>{load();const t=setInterval(load,30000);return ()=>clearInterval(t)},[]);
  const showDemo = demo || items?.length===0;
  const list = showDemo ? examples : items || [];
  const filtered = list.filter(s=>
    [s.name,s.host+':'+s.sshPort,role(s),...(s.facts?.sites||[]).map(site=>site.domain),...(s.facts?.services||[]),...(s.managed||[]).map(n=>names[n.kind])].join(' ').toLowerCase().includes(query.toLowerCase()));
  const server = filtered.find(s=>s.id===selected) || filtered[0];
  const close=()=>open('');
  const clear=()=>search('');
  const edit=modal==='edit';
  const existing=edit || server?.legacy ? server : null;
  return <section className="page fleet">
    <header><div><div className="eyebrow">ИНФРАСТРУКТУРА</div><h1>Серверы</h1></div>
      <div className="row">{items?.length>0 && <button onClick={()=>{clear();preview(!demo)}}>{demo?'К серверам':'Примеры схем'}</button>}
        <button className="primary" onClick={()=>open('new')}>＋ Подключить по SSH</button></div></header>
    {error && <p className="bad" role="alert">{error}</p>}
    {showDemo && <div className="fleet-hint"><b>Примеры схем</b>　{!items?.length?'Серверов пока нет. ':''}Выберите сценарий, чтобы увидеть путь трафика на демоданных.</div>}
    {!showDemo && items && server && <Network servers={items} server={server} select={id=>{clear();select(id)}}/>}
    {!showDemo && items && <div className="fleet-search"><input aria-label="Поиск" placeholder="Имя, IP, домен или сервис" value={query} onChange={e=>search(e.target.value)}/>
    </div>}
    {server ? <div className={showDemo?"fleet-layout":"fleet-layout live"}>{(showDemo || query) && <div className="fleet-list">{filtered.map(s=>
      <button key={s.id} aria-pressed={s===server} onClick={()=>select(s.id)}>
        <span>{s.name}<small>{s.demo?'Пример':s.host+':'+s.sshPort}</small></span>
        <span className={s.error?'bad':'muted'}>{s.error?'!':'›'}</span>
      </button>)}</div>}<Summary key={server.id} servers={list} server={server} navigate={navigate} open={open} reload={load}/></div> :
      items && <button onClick={clear}>Ничего не найдено · Сбросить фильтры</button>}
    {modal && <Modal title={edit?'Изменить сервер':'Подключение по SSH'} close={close}>
      <Form onSave={async values=>{
        values.readOnly=values.readOnly==="on";
        if(edit) await api('/servers/'+server.id,'PATCH',{group:server.group,tags:server.tags,...values});
        else {
          const input=await withFingerprint(values,ask);
          if(!input)return;
          const saved=await api('/servers','POST',input);
          select(saved.id);preview(false);
        }
        clear();close();await load();
      }}>
        <Labels server={modal==='new'?null:existing}/>
        {!edit && <><p>Опрос Linux без установки ПО и sudo. Данные доступа шифруются. Повторный опрос каждые 15 минут.</p>
          <SshFields inventory host={modal==='add'?server.host:''} port={modal==='add'?server.sshPort:22}/></>}
        <Submit>{edit?'Сохранить':'Подключить и опросить'}</Submit>
        {edit && <Action onClick={async()=>{
          if(!await ask('Удалить подключение и снимки из реестра? Сервисы и их отдельные подключения сохранятся.'))return;
          await api('/servers/'+server.id,'DELETE');close();clear();await load();
        }}>Удалить из реестра</Action>}
      </Form>
    </Modal>}
  </section>;
}
