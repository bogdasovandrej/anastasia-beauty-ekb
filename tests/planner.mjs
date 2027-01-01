import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
const worker = readFileSync(new URL('../bot/worker.js',import.meta.url),'utf8');
const planner = readFileSync(new URL('../planer.html',import.meta.url),'utf8').split('<script>')[1].split('</script>')[0];

function setup(){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE settings(k TEXT PRIMARY KEY, v TEXT);
    INSERT INTO settings VALUES ('planer_key','test'),('max_chat','2');
    CREATE TABLE bookings (id INTEGER PRIMARY KEY, day TEXT, start_min INTEGER, end_min INTEGER, service TEXT, status TEXT, attended INTEGER, attended_at TEXT, client_chat TEXT, client_kind TEXT, reminded_day INTEGER DEFAULT 0);
    CREATE TABLE open_months(ym TEXT); CREATE TABLE off_days(ym TEXT, day INTEGER);
    INSERT INTO open_months VALUES ('2028-02');
    INSERT INTO off_days VALUES ('2028-02',4);
    INSERT INTO bookings(id,day,start_min,end_min,service,status,client_chat,client_kind) VALUES
      (1,'2028-02-29',540,555,'Стрижка','active','2','tg'),
      (2,'2028-02-29',570,600,'Брови','active','2','max'),
      (3,'2028-02-29',630,690,'Брови','cancelled','2','tg');`);
  const calls=[];
  const env={PD_KEY:'test',MAX_TOKEN:'m',MAX_CLIENT_TOKEN:'c',TG_CLIENT_TOKEN:'t',TG_ADMIN_ID:2,TG_TOKEN:'t',
    DB:{prepare(sql){
      const q=db.prepare(sql);let params=[];
      return {bind(...args){params=args;return this},async first(){return q.get(...params)},
        async all(){return {results:q.all(...params)}},async run(){return {meta:q.run(...params)}}};
    },batch(qs){return Promise.all(qs.map(q=>q.all()))}}};
  const context={Date:class extends Date {static now(){return Date.parse('2028-02-28T05:10:00Z')}},
    console,URL,Request,Response,AbortSignal,setTimeout,clearTimeout,fetch:async(url,opt)=>{
      calls.push({url,body:JSON.parse(opt.body||'{}')});
      return Response.json({ok:true,message:{},data:{1:{name:'Тест',phone:'123'}}});
    }};
  vm.runInNewContext(worker.replace('export default {','var server = {'),context);
  const api=(path,body,key='test')=>context.server.fetch(new Request('https://localhost/planer/'+path+'&key='+key,
    body?{method:'POST',body:JSON.stringify(body)}:{}),env,{});
  return {context,calls,env,db,api};
}
test('month: authenticated, leap day, no contacts, one snapshot, no cancelled slots',async()=>{
  const {api,calls}=setup();
  const path='data?day=2028-02-01&month=1';
  assert.equal((await api(path,null,'wrong')).status,403);
  const r=await api(path);assert.equal(r.headers.get('cache-control'),'private, no-store');
  const {days,услуги}=await r.json();
  assert.equal(Object.keys(days).length,29);assert.equal(days['2028-02-04'].рабочий,false);
  assert.equal(days['2028-02-29'].записи.length,2);
  assert.equal(услуги.length,43);assert.equal(calls.length,0);
  assert.doesNotMatch(JSON.stringify(days),/телефон|имя|пометка/);
  const d=await (await api('data?day=2028-02-29&svc=0')).json();
  assert.equal(d.записи[0].имя,'Тест');assert.equal(d.услуги.length,0);
});
test('gateway aliases cannot insert a visit by accident or mark a different date',async()=>{
  const {api,db,calls}=setup();
  const visit='add?action=visit&day=2028-02-';
  assert.equal((await api(visit+'28',{id:1,пришёл:true})).status,404);
  assert.equal((await api(visit+'29',{id:1,пришёл:true})).status,200);
  assert.equal(db.prepare('SELECT attended FROM bookings WHERE id=1').get().attended,1);
  assert.equal((await api('add?action=name&day=2028-02-29',{id:1,name:'Добрый тест'})).status,200);
  assert.equal(calls.at(-1).body.name,'Добрый тест');
  assert.equal((await api('add?action=other&day=2028-02-29',{})).status,400);
  assert.equal(db.prepare('SELECT count(*) n FROM bookings').get().n,3);
});
test('master drafts do not overlap; Telegram and MAX planner buttons and MAX calendar',async()=>{
  const {context:c,calls,env}=setup();
  await c.setState(env,{day:'a'});await c.setState(env,{day:'b'},'max');
  assert.equal((await c.getState(env)).day,'a');assert.equal((await c.getState(env,'max')).day,'b');
  await c.handleTelegram(env,{message:{chat:{id:2},from:{id:2},text:'📖 Планер дня'}});
  assert.match(calls.at(-1).body.reply_markup.inline_keyboard[0][0].url,/planer.html/);
  const tap=payload=>c.handleMax(env,{update_type:'message_callback',callback:{payload,callback_id:'x'},message:{recipient:{chat_id:2}}});
  await tap('menu:planer');assert.equal(calls.at(-1).body.attachments[0].payload.buttons[0][0].type,'link');
  await tap('menu:grafik');const rows=calls.at(-1).body.attachments[0].payload.buttons;
  assert.ok(rows.every(r=>r.length<=7&&r.every(b=>b.text.trim())));
  assert.ok(rows.flat().find(b=>b.payload==='d:2028-02:4'));
});
test('two customer bots show fitting dates and time, state is separate',async()=>{
  const {context:c,calls,env}=setup();
  const tap=payload=>c.handleMaxClient(env,{update_type:'message_callback',callback:{payload,callback_id:'x'},message:{recipient:{chat_id:2}}});
  await tap('cs:0');assert.ok(calls.at(-1).body.message.text.includes('Февраль'));
  await tap('cd:2028-02-29');
  const slots=calls.at(-1).body.message.attachments[0].payload.buttons.flat();
  assert.ok(slots.some(b=>b.payload==='ct:600:2028-02-29:0'));assert.ok(!slots.some(b=>b.payload.startsWith('ct:540:')));
  await c.handleClientBot(env,{callback_query:{data:'cs:1',id:'y',message:{chat:{id:2},message_id:4}}});
  assert.notEqual((await c.cstate(env,2)).service,(await c.cstate(env,'max:2')).service);
});
test('day-before reminders only sent once to each bot in the scheduled window',async()=>{
  const {context:c,calls,env}=setup();
  assert.equal((await c.sendReminders(env,false)).напомнили,2);
  assert.equal((await c.sendReminders(env,false)).напомнили,0);
  assert.equal(calls.length,2);
});
test('phone calendar preserves Cyrillic and spans midnight UTC correctly',()=>{
  const {context:c}=setup(),line='SUMMARY:'+'Клиент 🌊'.repeat(20);
  const folded=c.foldCalendarLine(line);
  assert.ok(folded.split('\r\n').every(l=>Buffer.byteLength(l)<=75));
  assert.equal(folded.replaceAll('\r\n ',''),line);
  assert.equal(c.icsTime('2028-02-29',480),'20280229T030000Z');
});
function phone(source=planner){
  const storage=new Map(),elements={};
  const node=()=>({dataset:{},addEventListener(){},classList:{toggle(){}},querySelector(){return null}});
  const document={getElementById:id=>elements[id]??=node(),addEventListener(){}};
  const c={document,window:{addEventListener(){}},navigator:{onLine:true},location:{search:'',hash:''},URLSearchParams,setTimeout,clearTimeout,
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}};
  vm.runInNewContext(source,c);
  return c;
}
test('wrong cached day rejected, name survives an outage, escaped markup, no overlapping free slot',()=>{
  const c=phone(),d='2099-12-01';c.day=d;
  c.save('day_'+d,{day:'2099-12-02',записи:[]});assert.equal(c.loadDay(d),null);
  c.saveDay(d,{day:d,рабочий:true,записи:[{id:3,имя:'<Тест>',начало:540,конец:555}]});
  c.saveDay(d,{day:d,рабочий:true,записи:[{id:3,имя:'имя не загрузилось',начало:540,конец:555}]});
  const day=c.loadDay(d);assert.equal(day.записи[0].имя,'<Тест>');
  const html=c.timeline(day);assert.match(html,/&lt;Тест&gt;/);assert.doesNotMatch(html,/data-min="540"/);
  assert.match(html,/data-min="570"/);assert.match(html,/09:15/);
});
test('late response for yesterday cannot overwrite the selected day',async()=>{
  const c=phone(),a='2099-12-01',b='2099-12-02';
  c.KEY='test';c.day=a;c.render=()=>{};c.drawStrip=()=>{};
  let resolve;c.get=()=>new Promise(r=>resolve=r);
  const first=c.refresh();c.day=b;
  const second=c.refresh();
  resolve({month:b.slice(0,7),days:{[a]:{day:a,записи:[]},[b]:{day:b,записи:[]}}});
  await Promise.all([first,second]);assert.equal(c.data.day,b);assert.equal(c.synced,true);
});

const second = readFileSync(new URL('../planer-v2.html',import.meta.url),'utf8').split('<script>')[1].split('</script>')[0];

test('planner 2: every duration has only starts fitting in the day and avoiding other visits',()=>{
  const c=phone(second);c.day='2099-12-01';
  const services=JSON.parse(readFileSync(new URL('../prices.json',import.meta.url))).categories.flatMap(x=>x.services);
  const day={рабочий:true,записи:[{начало:810,конец:900},{начало:540,конец:555},{начало:1050,конец:1080}]};
  for(const service of services){
    c.filter={мин:service.m};
    const starts=Array.from(c.timeline(day).matchAll(/data-min="(\d+)"/g),x=>+x[1]);
    const expected=[];
    for(let i=480;i+service.m<=1200;i+=30)
      if(!day.записи.some(b=>i<b.конец&&i+service.m>b.начало))expected.push(i);
    assert.deepEqual(starts,expected,service.n);
    for(const now of [480,541,690,1051,1170,1200])
      assert.equal(c.firstFit(day,service.m,now),expected.find(n=>n>=now)??null,service.n);
  }
  assert.equal(c.firstFit({...day,рабочий:false},30,480),null);
  assert.doesNotMatch(c.timeline({...day,рабочий:false}),/data-min/);
});
test('planner 2 shares the saved day and pending contacts with the existing planner',()=>{
  const old=phone(),next=phone(second);
  next.localStorage=old.localStorage;
  const day='2099-11-02';old.day=next.day=day;
  old.saveDay(day,{day,рабочий:true,записи:[{id:44,имя:'Тест'}]});
  assert.equal(next.cachedDay(day).записи[0].имя,'Тест');
  next.keepName(44,'Новое имя','',true);
  assert.equal(old.loadDay(day).записи[0].имя,'Новое имя');
  next.months['2099-11']={savedAt:Date.now()+1,days:{[day]:{day,рабочий:true,записи:[]}}};
  assert.equal(next.cachedDay(day).записи.length,0);
});
test('planner 2 discards delayed responses and never marks an unseen day as empty offline',async()=>{
  const c=phone(second),a='2099-12-01',b='2099-12-02';
  c.KEY='test';c.day=a;c.render=()=>{};c.drawStrip=()=>{};
  let resolve;c.get=()=>new Promise(r=>resolve=r);
  const first=c.refresh();c.day=b;const next=c.refresh();
  resolve({month:b.slice(0,7),days:{[a]:{day:a,записи:[{id:4}]},[b]:{day:b,записи:[]}}});
  await Promise.all([first,next]);assert.equal(c.data.day,b);assert.equal(c.synced,true);
  assert.equal(c.cachedDay('2099-12-03'),null);
});
test('planner 2 does not resubmit a booking after uncertain delivery',async()=>{
  const c=phone(second);let calls=0;
  c.one=async()=>{calls++;throw Error('timeout')};
  await assert.rejects(c.api('/planer/add?day=2028-02-29',{method:'POST'}));
  assert.equal(calls,1);
});
test('customer button checks time, service and day before requesting a phone',async()=>{
  const {context:c,env}=setup();
  let state={service:'Стрижка женская',day:'2028-02-29'};
  for(const key of ['ct:600:2028-02-28:0','ct:600:2028-02-29:1','ct:600','ct:540:2028-02-29:0']){
    assert.ok(!(await c.selectClientTime(env,state,key)).slot);
    assert.equal(state.start,undefined);
  }
  const picked=await c.selectClientTime(env,state,'ct:600:2028-02-29:0');
  assert.equal(picked.slot.start,'10:00');assert.equal(picked.slot.end,'10:30');
});
test('both master bots show two planner links, private day summary and free windows',async()=>{
  const {context:c,calls,env}=setup();
  const tap=payload=>c.handleMax(env,{update_type:'message_callback',callback:{payload,callback_id:'x'},message:{recipient:{chat_id:2}}});
  await tap('menu:planer');
  assert.match(calls.at(-1).body.attachments[0].payload.buttons[1][0].url,/planer-v2\.html#key=/);
  await tap('menu:tomorrow');
  assert.match(calls.at(-1).body.text,/09:00–09:15/);assert.match(calls.at(-1).body.text,/10:00–20:00/);
  const send=(text,chat=2)=>c.handleTelegram(env,{message:{chat:{id:chat},from:{id:2},text}});
  await send('📖 Планер дня');assert.equal(calls.at(-1).body.reply_markup.inline_keyboard.length,2);
  await send('Завтра');assert.match(calls.at(-1).body.text,/Свободно/);
  const before=calls.length;await send('📖 Планер дня',-1);assert.equal(calls.length,before);
});
test('MAX and Telegram time selection keeps the same price and duration',async()=>{
  const {context:c,calls,env}=setup();
  const tg=data=>c.handleClientBot(env,{callback_query:{data,id:'y',message:{chat:{id:2},message_id:4}}});
  const max=payload=>c.handleMaxClient(env,{update_type:'message_callback',callback:{payload,callback_id:'x'},message:{recipient:{chat_id:2}}});
  for(const payload of ['cs:0','cd:2028-02-29','ct:600:2028-02-29:0']){await tg(payload);await max(payload)}
  assert.equal((await c.cstate(env,2)).start,600);assert.equal((await c.cstate(env,'max:2')).start,600);
  assert.match(calls.at(-1).body.message.text,/10:00–10:30/);
  assert.ok(calls.some(x=>x.body.text?.includes('10:00–10:30')&&x.body.text.includes('600')));
});

test('original installed shortcut and alternate URL keep the same planner and their manifest identities',()=>{
  const read=file=>readFileSync(new URL('../'+file,import.meta.url),'utf8');
  assert.equal(read('planer.html'),read('planer-v2.html').replace('planer-v2.webmanifest','manifest.webmanifest'));
  assert.equal(JSON.parse(read('manifest.webmanifest')).start_url,'planer.html');
  assert.equal(JSON.parse(read('planer-v2.webmanifest')).start_url,'planer-v2.html');
  assert.match(planner,/function fetchMonth/);
  assert.match(planner,/filterSvc/);
});

test('manual appointments: private, bounded, atomic overlap guard, explicit closed-day exception', async()=>{
  const {api,db,context,env}=setup();
  db.exec("ALTER TABLE bookings ADD COLUMN created_at TEXT; INSERT INTO off_days VALUES ('2028-02',29)");
  const day='2028-02-29', path='add?day='+day;
  const body={name:'Пример',start:600,service:'Запись вручную',duration:120,allowOff:true};
  assert.equal((await api(path,body,'wrong')).status,403);
  const external=await context.createBooking(env,{...body,day,phone:'79000000000',silent:true});
  assert.equal(external.ok,false);
  for(const delta of [{allowOff:false},{duration:0},{duration:-30},{duration:31},{start:1140},{start:570}]){
    assert.equal((await api(path,{...body,...delta})).status,400);
  }
  const res=await (await api(path,body)).json();
  assert.equal(res.ok,true);assert.equal(res.end,'12:00');
  assert.equal((await api(path,{...body,start:690})).status,400);
  assert.equal((await api(path,{...body,start:720})).status,200);
  assert.equal((await (await api('data?day='+day)).json()).рабочий,false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bookings WHERE service='Запись вручную'").get().n,2);
});

test('phone: durable draft, explicit cleanup, fail closed when out of storage',()=>{
  const c=phone(),disk={};
  c.localStorage=Object.assign(disk,{getItem:k=>disk[k],setItem:(k,v)=>{disk[k]=v},removeItem:k=>{delete disk[k]}});
  c.day='2099-12-03';c.crypto={randomUUID:()=>'example'};
  const b={name:'Пример',service:'Запись вручную',start:600,duration:120};
  assert.ok(c.persistDraft(b));
  const reopened=phone();
  reopened.localStorage=c.localStorage;
  assert.equal(reopened.drafts()[0].body.duration,120);
  assert.equal(reopened.drafts()[0].day,c.day);
  reopened.drop('draft_example');assert.equal(reopened.drafts().length,0);
  c.localStorage.setItem=()=>{throw Error('quota')};
  assert.equal(c.persistDraft(b),false);
});
test('duration filter respects end of day, adjoining appointments and exceptions',()=>{
  const c=phone();c.day='2099-12-03';c.durationFilter=120;
  c.data={рабочий:true,записи:[{id:1,начало:600,конец:720,имя:'Тест'}]};
  assert.equal(c.fits(480,120),true);assert.equal(c.fits(510,120),false);
  assert.equal(c.fits(720,120),true);assert.equal(c.fits(1080,120),true);assert.equal(c.fits(1110,120),false);
  assert.doesNotMatch(c.timeline(c.data),/data-min="510"|data-min="1110"/);
  c.data.рабочий=false;
  const closed=c.timeline(c.data);assert.match(closed,/Тест/);assert.doesNotMatch(closed,/data-min/);
});

test('archive is private, verified before rotating, contains no credentials or contacts, recovers after failure',async()=>{
  const {context:c,env,db}=setup(),objects=new Map();
  db.exec('ALTER TABLE bookings ADD COLUMN created_at TEXT');
  env.ADMIN_KEY='private';
  Object.assign(c,{crypto:globalThis.crypto,TextEncoder});
  let fail=false,writes=0;
  c.fetch=async (url,opt)=>{
    const row=JSON.parse(opt.body);
    assert.match(row.id,/^mk_schedule_1_[dv]\d+$/);
    if(url.endsWith('/put')){writes++;objects.set(row.id,row)}
    if(fail&&url.endsWith('/get'))throw Error('offline');
    return Response.json({ok:true,data:objects.get(row.id)});
  };
  const ops=(method,key,path='archive')=>c.server.fetch(new Request('https://localhost/ops/'+path,{method,headers:{'X-Admin-Key':key}}),env,{});
  assert.equal((await ops('POST','wrong')).status,403);
  assert.equal((await ops('GET','private')).status,405);
  assert.equal((await ops('GET','wrong','channels')).status,403);
  assert.equal((await (await ops('POST','private')).json()).count,3);
  assert.equal((await c.archiveSchedule(env)).changed,false);assert.equal(writes,1);
  const a=await c.getSetting(env,'archive_v1');
  const data=JSON.parse(objects.get(JSON.parse(a).id).note);
  assert.doesNotMatch(data.payload,/phone|name|client_chat|tg_msg_id|planer_key|private|pending/);
  const copy=JSON.parse(data.payload);
  assert.equal(copy.bookings.length,3);assert.equal(copy.days[0].day,4);
  db.exec("UPDATE bookings SET attended=1 WHERE id=2");
  fail=true;
  await assert.rejects(()=>c.archiveSchedule(env));
  assert.equal(await c.getSetting(env,'archive_v1'),a);
  fail=false;assert.equal((await c.archiveSchedule(env)).changed,true);
  const b=JSON.parse(await c.getSetting(env,'archive_v1'));
  objects.get(b.id).note='truncated';
  assert.equal((await c.archiveSchedule(env)).changed,true);
  db.exec("DELETE FROM bookings WHERE id>1");
  await assert.rejects(()=>c.archiveSchedule(env),/large drop/);
  db.exec('DELETE FROM bookings');
  await assert.rejects(()=>c.archiveSchedule(env),/invalid/);
});

test('both client bots reject a stale button after a new master booking and agree with public availability',async()=>{
  const {context:c,env,db}=setup();
  const day='2028-02-29',service='Стрижка женская',st={day,service};
  const cb='ct:600:'+day+':0';
  assert.equal((await c.selectClientTime(env,{...st},cb)).slot.min,600);
  db.exec("INSERT INTO bookings(id,day,start_min,end_min,status,service) VALUES (9,'2028-02-29',600,720,'new','Запись вручную')");
  const lagged=await c.selectClientTime(env,{...st},cb);
  assert.equal(lagged.slot,undefined);
  const api=await c.freeSlots(env,day,service);
  const keyboard=c.clientTimeView(st,api.slots);
  const shown=keyboard.rows.flat().map(b=>b.data).filter(k=>k.startsWith('ct:'));
  assert.ok(!shown.includes(cb)&&shown.includes('ct:720:'+day+':0'));
  assert.equal((await c.dayData(env,day,false)).записи.find(b=>b.id===9).конец,720);
  db.exec("UPDATE bookings SET status='cancelled' WHERE id=9");
  assert.equal((await c.selectClientTime(env,{...st},cb)).slot.min,600);
});
