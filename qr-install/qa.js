let qaCalls = new Map();
let qaWorker, activeSubscription;
function expiredBatch(b) {
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/London',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
  const part=t=>today.find(x=>x.type===t).value;
  return b.expiry_date < [part('year'),part('month'),part('day')].join('-');
}
function qaControl(b) {
  if(!expiredBatch(b) || b.quantity<=0) return '';
  return '<span data-qa="'+Number(b.id)+'" data-expiry="'+esc(b.expiry_date)+'">'+qaLabel(b.id,b.expiry_date)+'</span>';
}
function qaLabel(id,expiry) {
  const c=qaCalls.get(Number(id));
  if(!c || c.expiry_date!==expiry) return '<button onclick="requestQa('+Number(id)+',this)">Request QA</button>';
  if(c.concession_id) return 'Concession CON-'+String(Number(c.concession_id)).padStart(6,'0');
  if(isQa() && c.responder===profile.user_id) return '<button onclick="openQaConcession('+Number(id)+')">Create concession</button>';
  if(c.responder) return esc(c.responder_name)+' is on the way';
  return 'Waiting for QA '+(isQa()?'<button onclick="ackQa('+Number(c.id)+')">I’m on my way</button>':'');
}
function isQa(){return ['qa','qa_manager'].includes(profile?.role);}
async function refreshQa(){
  const r=await sb.from('qa_calls').select('id,concession_id,batch_id,expiry_date,requested_by,responder,responder_name,batches(batch_no,expiry_date,quantity,products(name))').order('id',{ascending:true});
  if(r.error){$('qaStatus').textContent='QA status unavailable. Contact QA directly if needed.';return;}
  qaCalls=new Map(r.data.map(c=>[Number(c.batch_id),c]));
  document.querySelectorAll('[data-qa]').forEach(el=>el.innerHTML=qaLabel(el.dataset.qa,el.dataset.expiry));
  $('qaQueue').innerHTML=isQa()?r.data.filter(c=>(!c.responder || (c.responder===profile.user_id && !c.concession_id)) && c.batches?.quantity>0 && c.expiry_date===c.batches.expiry_date && expiredBatch(c.batches)).map(c=>
    '<p>'+esc(c.batches.products.name)+' · '+esc(c.batches.batch_no)+' '+qaControl({...c.batches,id:c.batch_id})+'</p>').join(''):'';
  showPickerAcknowledgement(r.data);

}
const dismissedQaNotices = new Set();
function showPickerAcknowledgement(calls) {
  if (profile?.role !== 'picker' || document.hidden || document.getElementById('qaOnWay')) return;
  for (const call of calls) {
    if (!call.responder || call.requested_by !== profile.user_id) continue;
    const key = 'food-qa-seen:' + profile.user_id + ':' + call.id;
    if (dismissedQaNotices.has(key)) continue;
    try { if (localStorage.getItem(key)) continue; } catch {}
    const dialog = document.createElement('dialog');
    dialog.id = 'qaOnWay';
    dialog.setAttribute('aria-labelledby','qaOnWayTitle');
    dialog.innerHTML = '<h2 id="qaOnWayTitle">QA on the way</h2><p></p><button class="primary" autofocus>OK</button>';
    const batch = call.batches;
    dialog.querySelector('p').textContent = (call.responder_name || 'QA') + ' is on the way for ' +
      [batch?.products?.name, batch?.batch_no].filter(Boolean).join(' · ') + '.';
    dialog.addEventListener('cancel', event => event.preventDefault());
    dialog.querySelector('button').onclick = () => {
      dismissedQaNotices.add(key);
      try { localStorage.setItem(key,'1'); } catch {}
      dialog.close();
      dialog.remove();
      showPickerAcknowledgement(calls);
    };
    document.body.append(dialog);
    dialog.showModal();
    return;
  }
}
async function qaApi(body){
  const {data:{session}}=await sb.auth.getSession();
  const r=await fetch('/api/qa',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+session.access_token},body:JSON.stringify(body)});
  const result=await r.json();
  if(!r.ok)throw Error(result.error||'QA request failed');
  return result;
}
async function requestQa(batch,button){
  button.disabled=true;
  try{
    const r=await qaApi({action:'request',batch});
    $('qaStatus').textContent=r.sent===0?'Request recorded. No phone alert accepted. Contact QA directly.':'';
  }catch(e){$('qaStatus').textContent=e.message;}
  finally{await refreshQa();button.disabled=false;}
}
async function ackQa(id){
  const r=await sb.rpc('ack_expiry_qa',{call_id:id});
  if(r.error) $('qaStatus').textContent=r.error.message;
  await refreshQa();
}
function scannedExpired(batch,name){
  $('content').innerHTML='<div class="card"><b>Expired · Pick blocked</b><p>'+esc(name)+' · '+esc(batch.batch_no)+' · '+esc(batch.expiry_date)+'</p>'+qaControl(batch)+'</div>';
}
async function toggleQaDuty(){
  try{
    if(!qaWorker)throw Error('Open Food Stock Control from the iPhone Home Screen or in Chrome on Android to enable QA alerts.');
    let sub=activeSubscription;
    if($('qaDuty').dataset.on==='yes' && sub){
      await qaApi({action:'off',subscription:sub.toJSON()});
      await sub.unsubscribe();
      activeSubscription=null;
      $('qaDuty').dataset.on='no';
      $('qaDuty').textContent='Enable QA alerts';
      return;
    }
    if(!sub){
      const key=$('qaDuty').dataset.key;
      if(!key)throw Error('QA alerts are not configured.');
      const bytes=Uint8Array.from(atob(key.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
      sub=await qaWorker.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes});
    }
    activeSubscription=sub;
    await qaApi({action:'on',subscription:sub.toJSON()});
    $('qaDuty').dataset.on='yes';
    $('qaDuty').textContent='Go off duty';
  }catch(e){$('qaStatus').textContent=e.message;}
}
async function startQa(){
  await refreshQa();
  if(!window.qaTimer) window.qaTimer=setInterval(()=>{if(!document.hidden)refreshQa()},10000);
  if(!isQa())return;
  $('qaDuty').hidden=false;
  try{
    await navigator.serviceWorker.register('/qa-worker.js');
    const {key}=await qaApi({action:'key'});
    $('qaDuty').dataset.key=key||'';
    qaWorker=await navigator.serviceWorker.ready;
    activeSubscription=await qaWorker.pushManager.getSubscription();
    if(activeSubscription){
      $('qaDuty').dataset.on='yes';
      $('qaDuty').textContent='Go off duty';
    }
  }catch{$('qaStatus').textContent='Phone alerts unavailable. Check the QA queue here.';}
}

function openConcessionForm(title, description, fields, submitLabel, save, onSaved){
 const dialog=document.createElement('dialog');
 dialog.style.cssText='width:min(30rem,92vw);max-height:90vh;overflow:auto;box-sizing:border-box;border:0;border-radius:12px;padding:20px';
 const form=document.createElement('form');
 const heading=document.createElement('h2');
 heading.id='concessionFormTitle';
 heading.textContent=title;
 dialog.setAttribute('aria-labelledby',heading.id);
 const summary=document.createElement('p');
 summary.textContent=description;
 form.append(heading,summary);
 for(const field of fields){
  const label=document.createElement('label');
  label.style.cssText='display:block;margin:12px 0';
  label.textContent=field.label;
  const input=document.createElement(field.multiline?'textarea':'input');
  input.name=field.name;
  input.required=true;
  if(field.multiline){input.rows=4;}
  else{input.type='number';input.min='1';input.max=String(field.max);input.step='1';input.value='1';}
  input.style.cssText='display:block;width:100%;box-sizing:border-box;margin-top:4px';
  label.append(input);form.append(label);
 }
 const feedback=document.createElement('p');
 feedback.setAttribute('role','alert');
 const cancel=document.createElement('button'),submit=document.createElement('button');
 cancel.type='button';cancel.textContent='Cancel';cancel.onclick=()=>dialog.close();
 submit.type='submit';submit.textContent=submitLabel;
 form.append(feedback,cancel,submit);dialog.append(form);document.body.append(dialog);
 dialog.addEventListener('close',()=>dialog.remove(),{once:true});
 dialog.addEventListener('cancel',event=>{if(submit.disabled)event.preventDefault();});
 form.onsubmit=async event=>{
  event.preventDefault();
  if(submit.disabled)return;
  const values=Object.fromEntries(new FormData(form));
  for(const field of fields){
   if(!String(values[field.name]).trim()){feedback.textContent='Enter '+field.label.toLowerCase()+'.';form.elements[field.name].focus();return;}
  }
  submit.disabled=cancel.disabled=true;
  let result;
  try{
   result=await save(values);
   if(result.error)throw result.error;
  }catch(error){
   feedback.textContent=error.message||'Could not save the form.';
   submit.disabled=cancel.disabled=false;return;
  }
  dialog.close();
  await onSaved(result.data);
 };
 dialog.showModal();
}
function openQaConcession(batchId){
 const call=qaCalls.get(Number(batchId));
 if(!isQa() || !call || call.responder!==profile.user_id || call.concession_id) return;
 const batch=call.batches;
 openConcessionForm('Concession request',batch.products.name+' · Batch '+batch.batch_no+' · Expiry '+batch.expiry_date,[
  {name:'quantity',label:'Quantity for QA review',max:batch.quantity},
  {name:'reason',label:'Reason for concession',multiline:true}
 ],'Create concession',values=>sb.rpc('create_expiry_concession',{
  p_call:call.id,p_quantity:Number(values.quantity),p_reason:values.reason.trim()
 }),async id=>{ $('qaStatus').textContent='Concession CON-'+String(id).padStart(6,'0')+' created for QA review.';await refreshQa(); });
}
