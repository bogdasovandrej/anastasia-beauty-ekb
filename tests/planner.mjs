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
  assert.ok(slots.some(b=>b.payload==='ct:600'));assert.ok(!slots.some(b=>b.payload==='ct:540'));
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
function phone(){
  const storage=new Map(),elements={};
  const node=()=>({dataset:{},addEventListener(){},classList:{toggle(){}},querySelector(){return null}});
  const document={getElementById:id=>elements[id]??=node(),addEventListener(){}};
  const c={document,window:{addEventListener(){}},navigator:{onLine:true},location:{search:''},URLSearchParams,setTimeout,clearTimeout,
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}};
  vm.runInNewContext(planner,c);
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
