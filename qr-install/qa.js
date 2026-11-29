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
  if(c.review_stage==='DISPOSED') return 'Disposal completed · '+esc(String(c.review.discarded));
  if(c.review_stage==='USE') return 'Released under concession · '+esc(String(c.review.quantity))+' · '+esc(c.review.conditions);
  if(c.review_stage==='DISPOSAL' && c.responder!==profile.user_id) return 'On hold · disposal authorised';
  if(canReviewCall(c)) return '<button onclick="openQaConcession('+Number(id)+')">'+ (c.review_stage==='DISPOSAL'?'Confirm disposal':c.concession_id?'Continue QA review':'Start QA review') +'</button>';
  if(c.responder) return 'On hold · '+esc(c.responder_name)+' is reviewing';
  return 'Waiting for QA '+(isQa()?'<button onclick="ackQa('+Number(c.id)+')">I’m on my way</button>':'');
}
function canReviewCall(c){
 return isQa() && (c.responder===profile.user_id || (profile.role==='qa' && c.review?.needs_qa_signoff===true));
}
function isQa(){return ['qa','qa_manager'].includes(profile?.role);}
async function refreshQa(){
  const r=await sb.from('qa_calls').select('id,concession_id,review_stage,review_version,review,batch_id,expiry_date,requested_by,responder,responder_name,batches(batch_no,expiry_date,quantity,products(name))').order('id',{ascending:true});
  if(r.error){$('qaStatus').textContent='QA status unavailable. Contact QA directly if needed.';return;}
  qaCalls=new Map(r.data.map(c=>[Number(c.batch_id),c]));
  document.querySelectorAll('[data-qa]').forEach(el=>el.innerHTML=qaLabel(el.dataset.qa,el.dataset.expiry));
  $('qaQueue').innerHTML=isQa()?r.data.filter(c=>(!c.responder || (canReviewCall(c) && !['USE','DISPOSED'].includes(c.review_stage))) && c.batches?.quantity>0 && c.expiry_date===c.batches.expiry_date && expiredBatch(c.batches)).map(c=>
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
function showQaDuty(online){
  const button=$('qaDuty');
  button.dataset.on=online?'yes':'no';
  button.textContent=online?'QA online · Go offline':'QA offline · Go online';
  button.setAttribute('aria-pressed',String(online));
}
async function toggleQaDuty(){
  const button=$('qaDuty');
  if(button.disabled)return;
  button.disabled=true;
  try{
    if(!qaWorker)throw Error('Open Food Stock Control from the iPhone Home Screen or in Chrome on Android to enable QA alerts.');
    let sub=activeSubscription;
    if($('qaDuty').dataset.on==='yes' && sub){
      await qaApi({action:'off',subscription:sub.toJSON()});
      showQaDuty(false);
      if(await sub.unsubscribe())activeSubscription=null;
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
    showQaDuty(true);
  }catch(e){$('qaStatus').textContent=e.message;}
  finally{button.disabled=false;}
}
async function startQa(){
  await refreshQa();
  if(!window.qaTimer) window.qaTimer=setInterval(()=>{if(!document.hidden)refreshQa()},10000);
  const button=$('qaDuty');
  button.hidden=!isQa();
  if(!isQa())return;
  button.disabled=true;
  button.textContent='Checking QA duty…';
  try{
    await navigator.serviceWorker.register('/qa-worker.js');
    const {key}=await qaApi({action:'key'});
    $('qaDuty').dataset.key=key||'';
    qaWorker=await navigator.serviceWorker.ready;
    activeSubscription=await qaWorker.pushManager.getSubscription();
    const online=activeSubscription && (await qaApi({action:'duty',subscription:{endpoint:activeSubscription.endpoint}})).online;
    showQaDuty(!!online);
    button.disabled=false;
  }catch{button.textContent='QA duty unavailable';$('qaStatus').textContent='Phone alerts unavailable. Check the QA queue here.';}
}

function reviewActions(review,role){
 const actions=[['HOLD','Keep on hold']];
 if(role!=='qa' || review.date_type==='Unknown') return actions;
 actions.push(['DISPOSAL','Authorise disposal']);
 if(review.date_type==='Best before' && review.eligible==='yes' &&
    (review.customer_approval==='Not required' || (review.customer_approval==='Approved' && review.approval_ref.trim())) &&
    review.conditions.trim() && review.evidence.trim()) actions.push(['USE','Approve concession']);
 return actions;
}
function openQaConcession(batchId){
 const call=qaCalls.get(Number(batchId));
 if(!call || !canReviewCall(call) || ['USE','DISPOSED'].includes(call.review_stage))return;
 const batch=call.batches, previous=call.review||{}, disposal=call.review_stage==='DISPOSAL';
 const dialog=document.createElement('dialog'), form=document.createElement('form');
 dialog.style.cssText='width:min(32rem,92vw);max-height:90vh;overflow:auto;box-sizing:border-box';
 dialog.setAttribute('aria-label','Batch QA review');
 const heading=document.createElement('h2'), summary=document.createElement('p');
 heading.textContent=disposal?'Confirm disposal':'Batch QA review';
 summary.textContent=[batch.products.name,'Batch '+batch.batch_no,'Label date '+batch.expiry_date,'On hold'].join(' · ');
 form.append(heading,summary);
 function field(name,labelText,options){
  const label=document.createElement('label');
  label.textContent=labelText;
  const number=['quantity','discarded'].includes(name);
  const input=document.createElement(options?'select':number?'input':'textarea');
  input.name=name;
  if(options)for(const option of options)input.add(new Option(option,option));
  if(number){input.type='number';input.min='1';input.max=String(batch.quantity);input.step='1';}
  input.value=previous[name]??(options?options[0]:name==='quantity'?batch.quantity:'');
  input.required=number || name==='reason';
  input.style.cssText='display:block;width:100%;box-sizing:border-box;margin:4px 0 12px';
  label.append(input);form.append(label);
 }
 if(disposal){
  field('discarded','Quantity actually discarded (authorised '+previous.quantity+')');
 }else{
  field('date_type','Date type printed on the pack',['Unknown','Use by','Best before']);
  field('quantity','Quantity affected');field('reason','Issue found');
  field('evidence','Evidence checked');field('eligible','Eligible for concession under the site procedure?',['Unconfirmed','yes']);
  field('customer_approval','Customer or brand-owner approval',['Not assessed','Not required','Awaiting approval','Approved']);
  field('approval_ref','Approval reference');field('conditions','Reason for acceptance and conditions of use');
 }
 const controls=document.createElement('div'),feedback=document.createElement('p'),cancel=document.createElement('button');
 feedback.setAttribute('role','alert');cancel.type='button';cancel.textContent='Cancel';cancel.onclick=()=>dialog.close();
 form.append(feedback,controls,cancel);dialog.append(form);document.body.append(dialog);
 dialog.onclose=()=>dialog.remove();
 let busy=false;
 dialog.oncancel=e=>{if(busy)e.preventDefault();};
 function draw(){
  const values=Object.fromEntries(new FormData(form));
  controls.replaceChildren();
  for(const [action,label] of disposal?[['DISPOSED','Record completed disposal']]:reviewActions(values,profile.role)){
   const button=document.createElement('button');button.type='submit';button.value=action;button.textContent=label;
   controls.append(button);
  }
 }
 form.oninput=draw;
 form.onsubmit=async event=>{
  event.preventDefault();
  if(busy||!event.submitter)return;
  const action=event.submitter.value, review=Object.fromEntries(new FormData(form));
  if(action!=='HOLD' && !confirm(event.submitter.textContent+' for batch '+batch.batch_no+'?'))return;
  busy=true;cancel.disabled=true;
  try{
   const {error}=await sb.rpc('save_expiry_review',{p_call:call.id,p_version:call.review_version,p_review:review,p_action:action});
   if(error)throw error;
   dialog.close();await refreshQa();
  }catch(error){feedback.textContent=error.message||'Could not save QA review';}
  finally{busy=false;cancel.disabled=false;}
 };
 draw();dialog.showModal();
}
