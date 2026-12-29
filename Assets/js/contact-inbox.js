/* Candidate contact inbox only. No external fallback/send and no private session use. */
(function(root,factory){
 const api=factory(typeof module==='object'&&module.exports?require('./contact-validation.js'):root.MainraContactValidation);
 if(typeof module==='object'&&module.exports)module.exports=api;else root.MainraContactInbox=api;
})(typeof globalThis==='object'?globalThis:this,function(validator){
'use strict';
const URL='https://kkohnouumrfyurrsgluv.supabase.co';
const ENDPOINT=URL+'/rest/v1/rpc/submit_site_contact_v1';
const RESULT=new Set(['accepted','invalid','busy','rate_limited','unavailable','retry_conflict']);
function enabled(config){return config?.url===URL&&config?.catalogMode==='candidate-public-v1'&&config?.contactMode==='candidate-inbox-v1'&&/^sb_publishable_[A-Za-z0-9_-]+$/.test(config?.key||'');}
function transport(config,fetcher=fetch){
 if(!enabled(config))throw new Error('Contact delivery held');
 return async ({id,value},signal)=>{
  const response=await fetcher(ENDPOINT,{method:'POST',headers:{apikey:config.key,'Content-Type':'application/json'},credentials:'omit',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer',signal,
    body:JSON.stringify({p_submission_id:id,p_name:value.name,p_email:value.email,p_subject:value.subject,p_message:value.message,p_website_hp:''})});
  if(!response.ok)throw new Error('Unconfirmed contact response');
  const body=await response.json();
  if(!body||!RESULT.has(body.status))throw new Error('Unconfirmed contact status');
  return body.status;
 };
}
function controller(send,{newId=()=>crypto.randomUUID(),timeout=12000}={}){
 let pending=null,active=null;
 function running(){return !!active;}
 function uncertain(){return !!pending?.uncertain;}
 function cancel(){if(active)active.abort();}
 function abandon(){if(active)return false;pending=null;return true;}
 async function submit(payload){
   if(active)return {status:'working'};
   const checked=validator.validateContactMessage(payload);
   if(!checked.valid)return {status:'invalid_input',message:checked.honeypot?'Submission rejected. Please leave hidden website field empty.':checked.error};
   const key=JSON.stringify(checked.value);
   if(pending?.uncertain&&pending.key!==key)return {status:'previous_unknown'};
   if(!pending||pending.key!==key)pending={id:newId(),key,uncertain:false};
   const receipt=pending,abort=new AbortController();active=abort;
   let onAbort,timer;
   try{
     const cancellation=new Promise((_,reject)=>{onAbort=()=>reject(new Error('Unconfirmed'));abort.signal.addEventListener('abort',onAbort,{once:true});});
     timer=setTimeout(()=>abort.abort(),timeout);
     const status=await Promise.race([Promise.resolve().then(()=>send({id:receipt.id,value:checked.value},abort.signal)),cancellation]);
     if(!RESULT.has(status))throw new Error('Unknown contact response');
     if(status==='accepted'){pending=null;return {status};}
     // Explicit server responses indicate the attempted operation did not insert
     // another row. Conflict means this receipt was bound to a different payload.
     if(status==='retry_conflict'){receipt.uncertain=true;return {status:'previous_unknown'};}
     // A previous unknown cannot be cleared by a subsequent busy/rate-limited/error
     // response; only confirmed acceptance settles it.
     return {status};
   }catch(_){receipt.uncertain=true;return {status:'unknown'};}
   finally{clearTimeout(timer);abort.signal.removeEventListener('abort',onAbort);if(active===abort)active=null;}
 }
 return {submit,cancel,abandon,running,uncertain};
}
function mount(form,config,{fetcher=fetch,newId=()=>crypto.randomUUID(),timeout=12000}={}){
 if(!form)return null;
 const fieldset=form.querySelector('fieldset'), button=form.querySelector('#contactSubmitBtn');
 const status=form.querySelector('#contactFormStatus'),cancel=form.querySelector('#contactCancelBtn');
 const abandon=form.querySelector('#contactNewAttemptBtn'),notice=form.parentElement.querySelector('.contact-maintenance');
 const show=(message,type='info')=>{status.style.display='block';status.dataset.state=type;status.textContent=message;};
 // Register the handler even when disabled; no browser default submission.
 form.addEventListener('submit',e=>e.preventDefault());
 if(!enabled(config)||!fieldset||!button||!status||!cancel||!abandon||!notice||typeof crypto.randomUUID!=='function')return null;
 const inbox=controller(transport(config,fetcher),{newId,timeout});
 notice.replaceChildren(document.createTextNode('Messages are saved to the Mainra Games inbox. No email is sent automatically. If delivery is unavailable, email '));
 const link=document.createElement('a');link.href='mailto:mainragames@gmail.com';link.textContent='mainragames@gmail.com';notice.append(link,document.createTextNode(' directly.'));
 fieldset.disabled=false;button.disabled=false;button.textContent='Send message';
 cancel.hidden=true;abandon.hidden=true;
 function refresh(){const busy=inbox.running();fieldset.disabled=busy;button.disabled=busy;button.textContent=busy?'Sending…':'Send message';cancel.hidden=!busy;abandon.hidden=busy||!inbox.uncertain();}
 cancel.addEventListener('click',()=>{inbox.cancel();cancel.disabled=true;});
 abandon.addEventListener('click',()=>{
  if(!inbox.uncertain())return;
  // The label itself states the prior delivery may have happened. Starting a new
  // attempt does not send anything until the person presses Send again.
  if(!window.confirm('The previous message may already have been saved. Begin a separate new attempt?'))return;
  inbox.abandon();show('Separate attempt ready. Nothing was sent.');refresh();
 });
 form.addEventListener('submit',async e=>{
  e.preventDefault();
  if(inbox.running())return;
  const fields={};for(const k of ['name','email','subject','message','website_hp'])fields[k]=form.elements.namedItem(k)?.value||'';
  const op=inbox.submit(fields);refresh();cancel.disabled=false;
  if(inbox.running())show('Sending to the Mainra inbox…');
  const result=await op;
  if(result.status==='accepted'){form.reset();show('Message saved to the Mainra Games inbox. Thank you!','success');}
  else if(result.status==='invalid_input')show(result.message,'error');
  else if(result.status==='invalid')show('Message was rejected. Check your fields and try again.','error');
  else if(inbox.uncertain()&&['rate_limited','busy','unavailable','invalid'].includes(result.status))show('Earlier delivery is still unconfirmed; this retry was not accepted. Keep the same text and try again later.','error');
  else if(result.status==='rate_limited')show('Message not saved: submission limit reached. Try again later or email manually.','error');
  else if(result.status==='busy')show('Inbox is busy. This attempt was not saved; please try again.','error');
  else if(result.status==='unavailable')show('Inbox is temporarily unavailable. No successful save confirmed. Try later or email manually.','error');
  else if(result.status==='unknown')show('Delivery could not be confirmed. Your draft is kept. Retry the same message to check safely; avoid sending a separate copy by email.','error');
  else if(result.status==='previous_unknown')show('The previous delivery is unresolved. Restore its original text and retry, or choose “Start separate attempt”.','error');
  refresh();
 });
 return inbox;
}
return {enabled,transport,controller,mount};
});
