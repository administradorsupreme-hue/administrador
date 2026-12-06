import {makePix} from './_lib/pix-payload.js';
import {createCipheriv,randomBytes,createHash} from 'node:crypto';
import {createClient} from '@supabase/supabase-js';
export default async function handler(req,res){
 // Compatibilidade com a aba Personalização sem criar outra função serverless.
 const extraActions = new Set(['settings','saveSettings','savePaymentProvider','coupons','saveCoupon','notifications','addNotification','sales','orders','customers']);
 const requestedAction = req.method === 'GET' ? req.query?.action : req.body?.action;
 if(req.query?.extra === '1' || extraActions.has(requestedAction)) return adminExtrasHandler(req,res);
 res.setHeader('Cache-Control','no-store');
 if(!['GET','POST'].includes(req.method))return res.status(405).json({error:'Método inválido'});
 const {SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY}=process.env;
 if(!SUPABASE_URL||!SUPABASE_SERVICE_ROLE_KEY)return res.status(503).json({error:'Configure SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY na Vercel'});
 const db=createClient(SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
 const token=(req.headers.authorization||'').replace(/^Bearer /i,'');
 const {data:{user},error:authError}=await db.auth.getUser(token);
 if(authError||!user)return res.status(401).json({error:'Faça login na loja'});
 const {data:member,error:memberError}=await db.from('kaneki_admins').select('user_id').eq('user_id',user.id).maybeSingle();
 if(memberError)return res.status(500).json({error:'Erro ao consultar administradores'});
 let supportMember=null;
 if(!member){
  const sr=await db.from('kaneki_support_agents').select('user_id').eq('user_id',user.id).maybeSingle();
  if(sr.error)return res.status(503).json({error:'Acesso de atendentes não instalado. Execute o SQL do ZIP no Supabase.'});
  supportMember=sr.data;
 }
 if(!member&&!supportMember)return res.status(403).json({error:'Sua conta não possui acesso ao painel'});
 const isSupport=!!supportMember&&!member;
 const requestedRoleAction=String(req.method==='GET'?req.query?.action:req.body?.action||'');
 if(isSupport&&!new Set(['access','overview','messages','ticketClaim','reply','adminSelfProfile']).has(requestedRoleAction))return res.status(403).json({error:'O cargo Atendente só pode responder tickets e alterar seu próprio perfil'});
 const isOwner=String(user.email||'').toLowerCase()===String(process.env.KANEKI_OWNER_EMAIL||'administradorsupreme@gmail.com').toLowerCase();
 const send=async q=>{const {data,error}=await q;if(error)throw Error(error.message);return data};
 const claimFor=async ticketId=>await send(db.from('kaneki_ticket_claims').select('ticket_id,admin_id,claimed_at').eq('ticket_id',ticketId).maybeSingle());
 const allowedTicket=async ticketId=>{
   const ticket=await send(db.from('kaneki_tickets').select('id,status').eq('id',ticketId).maybeSingle());
   if(!ticket)return {ticket:null,claim:null,allowed:false};
   const claim=await claimFor(ticketId);
   return {ticket,claim,allowed:isOwner||!claim||claim.admin_id===user.id};
 };

 try{
 const action=req.method==='GET'?req.query.action:req.body?.action;
 if(['ticketPixGet','ticketPixPreview','ticketPixCreate','ticketPixCancel','ticketPixPaid'].includes(action)){
   if(action!=='ticketPixGet'&&req.method!=='POST')return res.status(405).json({error:'POST obrigatório'});
   const id=String(action==='ticketPixGet'?req.query?.ticketId:req.body?.ticketId||'');if(!/^[0-9a-f-]{36}$/i.test(id))return res.status(400).json({error:'Ticket inválido'});
   const access=await allowedTicket(id);
   if(!access.allowed||!access.ticket)return res.status(403).json({error:'Você não tem acesso a este ticket'});
   if(action==='ticketPixGet'){const {data,error}=await db.from('kaneki_ticket_pix').select('id,amount,recipient,city,status,created_at').eq('ticket_id',id).order('created_at',{ascending:false}).limit(1).maybeSingle();if(error)throw error;return res.json({pix:data||null});}
   if(access.ticket.status!=='open')return res.status(409).json({error:'Ticket encerrado'});
   if(action==='ticketPixPreview'){
     const amount=Number(req.body?.amount),recipient=String(req.body?.recipient||'').trim(),city='BRASIL',key=String(req.body?.pixKey||'').trim();
     if(!Number.isFinite(amount)||amount<0.01||amount>100000||Math.abs(Math.round(amount*100)-amount*100)>1e-7)return res.status(400).json({error:'Valor Pix inválido'});
     if(recipient.length<2||recipient.length>25||city.length<2||city.length>15||key.length<3||key.length>77)return res.status(400).json({error:'Informe chave, nome do recebedor e cidade válidos'});
     const payload=makePix(key,amount,recipient,city,'CCGPREVIEW');
     if(!payload)return res.status(400).json({error:'Chave Pix inválida'});
     return res.json({payload});
   }
   if(action==='ticketPixCreate'){
     const amount=Number(req.body?.amount),recipient=String(req.body?.recipient||'').trim(),city='BRASIL',key=String(req.body?.pixKey||'').trim();
     if(!Number.isFinite(amount)||amount<0.01||amount>100000||Math.round(amount*100)!==amount*100&&Math.abs(Math.round(amount*100)-amount*100)>1e-7)return res.status(400).json({error:'Valor Pix inválido'});
     if(recipient.length<2||recipient.length>25||city.length<2||city.length>15||key.length<3||key.length>77)return res.status(400).json({error:'Informe chave, nome do recebedor e cidade válidos'});
     const ref='CCG'+Date.now().toString(36).toUpperCase();const payload=makePix(key,amount,recipient,city,ref);
     if(!payload)return res.status(400).json({error:'Dados Pix inválidos'});
     const {error:previous}=await db.from('kaneki_ticket_pix').update({status:'cancelled'}).eq('ticket_id',id).eq('status','pending');if(previous)throw previous;
     const {data,error}=await db.from('kaneki_ticket_pix').insert({ticket_id:id,created_by:user.id,amount,pix_key:key,recipient,city,payload,status:'pending'}).select('id,amount,status,created_at').single();if(error)throw error;
     return res.json({ok:true,pix:data});
   }
   const reqId=String(req.body?.pixId||'');if(!/^[0-9a-f-]{36}$/i.test(reqId))return res.status(400).json({error:'Cobrança inválida'});
   const {data,error}=await db.from('kaneki_ticket_pix').update({status:action==='ticketPixPaid'?'confirmed_manual':'cancelled',updated_at:new Date().toISOString()}).eq('id',reqId).eq('ticket_id',id).eq('status','pending').select('id').maybeSingle();if(error)throw error;
   if(!data)return res.status(409).json({error:'Cobrança já alterada'});
   return res.json({ok:true});
 }
 if(action==='apSettingsGet'){
   const {data,error}=await db.from('ap_settings').select('config').eq('id',1).maybeSingle();if(error)throw error;
   return res.json({config:data?.config||null});
 }
 if(action==='apSettingsSave'){
   if(req.method!=='POST')return res.status(405).json({error:'POST obrigatório'});
   const c=req.body?.config;
   const modes=['mobile','emulador','misto'], keys=modes.flatMap(m=>[1,2,3,4].map(s=>`${m}-${s}`));
   if(!c||typeof c!=='object'||Array.isArray(c))return res.status(400).json({error:'Configuração inválida'});
   const amounts=Array.isArray(c.amounts)?[...new Set(c.amounts.map(Number))]:[];
   if(!amounts.length||amounts.length>40||amounts.some(v=>!Number.isFinite(v)||v<0.01||v>500||Math.abs(Math.round(v*100)-v*100)>0.000001))return res.status(400).json({error:'Valores inválidos (R$ 0,01 até R$ 500,00)'});
   if(!c.enabled||!c.options)return res.status(400).json({error:'Modalidades inválidas'});
   const enabled={}, options={}, labels={};
   for(const mode of modes){enabled[mode]=[...new Set((c.enabled[mode]||[]).map(Number))].filter(v=>[1,2,3,4].includes(v));labels[mode]=String(c.labels?.[mode]||mode).trim().slice(0,28);}
   for(const key of keys){const list=c.options[key]||[];if(!Array.isArray(list)||list.length>3||((enabled[key.split('-')[0]]||[]).includes(Number(key.split('-')[1]))&&!list.length)||list.some(v=>typeof v!=='string'||!v.trim()||v.length>45))return res.status(400).json({error:'Opção inválida para '+key});options[key]=list.map(v=>v.trim());}
   const config={title:String(c.title||'AP Apostado').slice(0,65),subtitle:String(c.subtitle||'').slice(0,250),buttonText:String(c.buttonText||'AP').slice(0,8),roomImage:String(c.roomImage||'').slice(0,1000),roomMedia:String(c.roomMedia||'').slice(0,1500), amounts:amounts.sort((a,b)=>b-a),enabled,options,labels};
   if(config.roomImage&&!/^https:\/\//i.test(config.roomImage))return res.status(400).json({error:'Imagem deve usar URL HTTPS'});
   if(config.roomMedia&&!/^https:\/\//i.test(config.roomMedia))return res.status(400).json({error:'Mídia do card deve usar URL HTTPS'});
   const {error}=await db.from('ap_settings').upsert({id:1,config,updated_by:user.id,updated_at:new Date().toISOString()},{onConflict:'id'});if(error)throw error;
   return res.json({ok:true,config});
 }
 if(action==='adminSelfProfile'){
   if(req.method==='GET')return res.json({name:user.user_metadata?.full_name||user.user_metadata?.name||'',avatar:user.user_metadata?.avatar_url||user.user_metadata?.picture||'',email:user.email});
   const name=String(req.body?.name||'').trim();if(name.length<2||name.length>60)return res.status(400).json({error:'Nome deve ter de 2 a 60 caracteres'});
   let avatar=user.user_metadata?.avatar_url||user.user_metadata?.picture||'';
   if(isSupport&&req.body?.photoData)return res.status(403).json({error:'Atendentes podem alterar somente o nome'});
   if(req.body?.photoData){const value=String(req.body.photoData),matched=/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(value);
     if(!matched)return res.status(400).json({error:'Use PNG, JPG ou WebP'});
     const buffer=Buffer.from(matched[2],'base64');if(buffer.length>2*1024*1024||buffer.length<100)return res.status(400).json({error:'Imagem deve ter até 2 MB'});
     const ext=matched[1]==='jpeg'?'jpg':matched[1],file=`admin-profiles/${user.id}/${Date.now()}.${ext}`;
     const {error:uploadError}=await db.storage.from('kaneki-product-images').upload(file,buffer,{contentType:`image/${matched[1]}`,upsert:false});if(uploadError)throw uploadError;
     avatar=db.storage.from('kaneki-product-images').getPublicUrl(file).data.publicUrl;
   }
   const {data,error}=await db.auth.admin.updateUserById(user.id,{user_metadata:{...user.user_metadata,full_name:name,name,avatar_url:avatar,picture:avatar}});
   if(error)throw error;return res.json({ok:true,name,avatar});
 }
 if(action==='access')return res.json({allowed:true,owner:isOwner,role:isSupport?'support':'admin'});
 if(['adminList','adminGrant','adminRevoke','supportGrant','supportRevoke'].includes(action)){
   if(String(user.email||'').toLowerCase()!=='administradorsupreme@gmail.com')return res.status(403).json({error:'Somente o proprietário pode gerenciar administradores'});
   // O apelido serve somente para localizar; a permissão é concedida ao ID imutável do Supabase.
   // Não selecionar a primeira conta quando houver apelidos iguais.
   const findUser=async term=>{
     const query=String(term||'').trim().toLocaleLowerCase('pt-BR');
     if(!query||query.length>160)return {error:'Informe o nick ou e-mail da pessoa.'};
     const matches=[];
     for(let page=1;page<=100;page++){
       const {data,error}=await db.auth.admin.listUsers({page,perPage:100});
       if(error)throw error;
       const users=data?.users||[];
       for(const u of users){
         const names=[u.user_metadata?.username,u.user_metadata?.user_name,u.user_metadata?.name,u.user_metadata?.full_name,u.user_metadata?.display_name,u.user_metadata?.preferred_username];
         if(String(u.email||'').toLocaleLowerCase('pt-BR')===query||
            names.some(n=>String(n||'').trim().toLocaleLowerCase('pt-BR')===query)||
            String(u.id||'').toLowerCase()===query)matches.push(u);
       }
       if(users.length<100)break;
     }
     if(matches.length>1)return {error:'Existem '+matches.length+' contas com esse nick. Para segurança, use o ID único da conta ou um e-mail cadastrado.'};
     if(!matches.length)return {error:'Nick não encontrado no Supabase. A pessoa precisa entrar no site pelo menos uma vez antes de receber acesso.'};
     return {user:matches[0]};
   };
   if(action==='adminList'){
     const members=await send(db.from('kaneki_admins').select('user_id'));
     const support=await send(db.from('kaneki_support_agents').select('user_id'));
     const items=[];
     for(const m of [...members.map(x=>({...x,role:'admin'})),...support.filter(x=>!members.some(m=>m.user_id===x.user_id)).map(x=>({...x,role:'support'}))]){
       const {data,error}=await db.auth.admin.getUserById(m.user_id);
       if(error)continue;
       const u=data?.user;
       if(u)items.push({id:u.id,email:u.email||'',username:u.user_metadata?.username||u.user_metadata?.user_name||u.user_metadata?.name||u.user_metadata?.full_name||u.user_metadata?.display_name||'',anonymous:!!(u.is_anonymous||u.app_metadata?.provider==='anonymous'),owner:String(u.email||'').toLowerCase()==='administradorsupreme@gmail.com',role:m.role});
     }
     return res.json({items});
   }
   if(req.method!=='POST')return res.status(405).json({error:'Método inválido'});
   const found=await findUser(req.body?.identifier);
   if(found.error)return res.status(found.error.startsWith('Existem')?409:404).json({error:found.error});
   const target=found.user;
   if(action==='supportGrant'){
     if(String(target.email||'').toLowerCase()==='administradorsupreme@gmail.com')return res.status(403).json({error:'Proprietário não pode ser atendente'});
     if(await send(db.from('kaneki_admins').select('user_id').eq('user_id',target.id).maybeSingle()))return res.status(409).json({error:'Esta conta já é administradora. Remova seu acesso total antes de transformá-la em atendente.'});
     await send(db.from('kaneki_support_agents').upsert({user_id:target.id,granted_by:user.id},{onConflict:'user_id'}));
     return res.json({ok:true,email:target.email});
   }
   if(action==='supportRevoke'){
     await send(db.from('kaneki_support_agents').delete().eq('user_id',target.id));
     return res.json({ok:true});
   }
   if(action==='adminGrant'){
     await send(db.from('kaneki_admins').upsert({user_id:target.id},{onConflict:'user_id'}));
     return res.json({ok:true,email:target.email});
   }
   if(String(target.email||'').toLowerCase()==='administradorsupreme@gmail.com')return res.status(403).json({error:'O proprietário não pode ser removido'});
   await send(db.from('kaneki_admins').delete().eq('user_id',target.id));
   return res.json({ok:true});
 }
 if(String(action||'').startsWith('maintenance')){
   if(!isOwner)return res.status(403).json({error:'Somente o proprietário pode usar a manutenção'});
   if(action==='maintenanceStatus')return res.json({allowed:true});
   if(action==='maintenanceChatPreview'){
     const {count,error}=await db.from('kaneki_community_messages').select('id',{count:'exact',head:true});
     if(error)throw Error(error.message);return res.json({count:count||0});
   }
   if(action==='maintenanceClearChat'){
     if(req.method!=='POST'||req.body?.confirm!=='LIMPAR CHAT')return res.status(400).json({error:'Confirmação obrigatória'});
     const {count,error:countError}=await db.from('kaneki_community_messages').select('id',{count:'exact',head:true});if(countError)throw Error(countError.message);
     // Campos usados pela implementação atual do Chat Geral; nunca apaga tickets nem mensagens das salas.
     const {error}=await db.from('kaneki_community_messages').delete().gte('created_at','1970-01-01T00:00:00Z');
     if(error)throw Error(error.message);return res.json({ok:true,deleted:count||0});
   }
   if(action==='maintenanceMediaScan'){
     const buckets=['kaneki-product-images','category-icons','kaneki-brand','kaneki-ticket-files'];const report=[];
     for(const bucket of buckets){
       try{
         const {data,error}=await db.storage.from(bucket).list('',{limit:1000,sortBy:{column:'name',order:'asc'}});if(error){report.push(bucket+': não foi possível listar ('+error.message+')');continue;}
         const items=(data||[]).filter(x=>x.id && x.name); const seen=new Map();let flagged=0;
         for(const item of items){const name=item.name;const k=name.toLowerCase().replace(/(?:[-_]copy|\s*\(\d+\))(?=\.)/g,'');const prev=seen.get(k);if(prev){report.push('Possível nome repetido em '+bucket+': '+prev+' / '+name);flagged++;}else seen.set(k,name);
           const mime=String(item.metadata?.mimetype||'');if(/\.(?:png|jpe?g|webp|gif|avif)$/i.test(name)&&mime&&!mime.startsWith('image/')){report.push('Tipo suspeito em '+bucket+': '+name+' ('+mime+')');flagged++;}}
         report.push(bucket+': '+items.length+' arquivos no nível principal; '+flagged+' suspeitas. Subpastas e conteúdo visual não analisados.');
       }catch(e){report.push(bucket+': '+e.message)}
     }
     return res.json({report});
   }
   if(action==='maintenanceColorPreview'||action==='maintenanceColorApply'){
     const palette={'#7165ff':'#b52338','#8b7dff':'#c63a4d','#7518ec':'#b52338','#7119e8':'#ad2239','#5a20b7':'#702031','#d33fff':'#c83144','#301038':'#311316','#c52df6':'#c83144','#49334f':'#702031','#a59bff':'#d54b5d','#a69bff':'#d54b5d','#b2aaff':'#d79ba4','#8d80ff':'#d54b5d','#b3aaff':'#d79ba4','#a69cff':'#d54b5d','#6b21dd':'#7d2432','#8c18e9':'#ad2239','#7827da':'#b52338','#7531d3':'#702031'};
     const {data,error}=await db.from('kaneki_site_design').select('*').eq('id',1).maybeSingle();if(error)throw Error(error.message);if(!data)return res.json({count:0,details:[]});
     const updates={};let count=0;const details=[];
     function transform(value,path){
       if(typeof value==='string'&&/^#[0-9a-f]{6}$/i.test(value.trim())){const replacement=palette[value.trim().toLowerCase()];if(replacement){count++;details.push(path+': '+value+' → '+replacement);return replacement;}return value;}
       if(Array.isArray(value))return value.map((v,i)=>transform(v,path+'['+i+']'));
       if(value&&typeof value==='object'){const o={};for(const [k,v] of Object.entries(value))o[k]=transform(v,path+'.'+k);return o;}
       return value;
     }
     // Apenas campos de cor conhecidos e personalização; IDs, links e referências são preservados.
     for(const [key,value] of Object.entries(data)){
       if(key==='visual_customization'||(/_color$/.test(key)&&typeof value==='string')){
         const transformed=transform(value,key);if(JSON.stringify(transformed)!==JSON.stringify(value))updates[key]=transformed;
       }
     }
     if(action==='maintenanceColorPreview')return res.json({count,details:details.slice(0,70)});
     if(req.method!=='POST'||req.body?.confirm!=='CORRIGIR CORES')return res.status(400).json({error:'Confirmação obrigatória'});
     if(count){const {error:saveError}=await db.from('kaneki_site_design').update(updates).eq('id',1);if(saveError)throw Error(saveError.message);}
     return res.json({ok:true,updated:count});
   }
   return res.status(400).json({error:'Ferramenta de manutenção desconhecida'});
 }
 if(action==='access')return res.json({allowed:true});
 if(action==='overview'){
  const [products,categories,tickets,orders]=isSupport?[[],[],await send(db.from('kaneki_tickets').select('id,order_id,user_id,status,created_at').eq('status','open').order('created_at',{ascending:false}).limit(100)),[]]:await Promise.all([send(db.from('products').select('id,name,category,price_cents,image_url,is_active,description,stock_quantity,infinite_stock,delivery_type').order('name').limit(500)),send(db.from('kaneki_store_categories').select('*').order('name')),send(db.from('kaneki_tickets').select('id,order_id,user_id,status,created_at').eq('status','open').order('created_at',{ascending:false}).limit(100)),send(db.from('orders').select('id,status,created_at').order('created_at',{ascending:false}).limit(100))]);
  // Só tickets livres, assumidos pelo próprio ADM ou visíveis ao proprietário.
  const activeClaims=await send(db.from('kaneki_ticket_claims').select('ticket_id,admin_id,claimed_at').in('ticket_id',tickets.length?tickets.map(t=>t.id):['00000000-0000-0000-0000-000000000000']));
  const claimsById=new Map(activeClaims.map(c=>[c.ticket_id,c]));
  const visibleTickets=tickets.filter(t=>isOwner||!claimsById.has(t.id)||claimsById.get(t.id).admin_id===user.id);
  tickets.splice(0,tickets.length,...visibleTickets);
  // Customer names and profile images for the WhatsApp-style owner inbox.
  // Do not expose client profiles to other admins or unauthenticated users.
  const customerIds=[...new Set(tickets.map(t=>t.user_id).filter(Boolean))];
  const customerProfiles=new Map();
  {
   await Promise.all(customerIds.map(async id=>{
    try{
     const {data,error}=await db.auth.admin.getUserById(id);
     if(error||!data?.user)return;
     const account=data.user,meta=account.user_metadata||{};
     const rawAvatar=String(meta.avatar_url||meta.picture||'').trim();
     const avatar_url=/^https:\/\/[^\s]+$/i.test(rawAvatar)?rawAvatar.slice(0,1000):null;
     const name=String(meta.full_name||meta.name||meta.user_name||meta.username||account.email?.split('@')[0]||'Cliente').slice(0,90);
     customerProfiles.set(id,{name,email:String(account.email||'').slice(0,254),avatar_url});
    }catch(err){console.warn('Perfil do ticket indisponível',err?.message)}
   }));
  }
  const ticketOrderIds=[...new Set(tickets.map(t=>t.order_id).filter(Boolean))];
  const itemsByOrder=new Map();
  if(isOwner&&ticketOrderIds.length){
   for(let i=0;i<ticketOrderIds.length;i+=100){
    const batch=ticketOrderIds.slice(i,i+100);
    const {data:items,error:ie}=await db.from('order_items').select('order_id,product_name,product_image_url,quantity').in('order_id',batch);
    if(ie){console.warn('Produtos dos tickets indisponíveis:',ie.message);break;}
    for(const item of items||[]){const list=itemsByOrder.get(item.order_id)||[];list.push({name:item.product_name,image_url:item.product_image_url,quantity:item.quantity});itemsByOrder.set(item.order_id,list)}
   }
  }
  const apTicketIds=tickets.filter(t=>!t.order_id).map(t=>t.id);
  const apTicketInfo=new Map();
  if(apTicketIds.length){
   const {data:links,error:le}=await db.from('ap_ticket_links').select('ticket_id,match_id').in('ticket_id',apTicketIds);
   if(!le&&links?.length){const {data:matches}=await db.from('ap_matches').select('id,mode,squad,gelo,amount').in('id',links.map(x=>x.match_id));
    const byId=new Map((matches||[]).map(m=>[m.id,m]));for(const link of links){const m=byId.get(link.match_id);if(m)apTicketInfo.set(link.ticket_id,`🎮 AP ${m.squad}v${m.squad} ${m.mode==='mobile'?'Mobile':m.mode==='emulador'?'Emulador':'Misto'} • R$ ${Number(m.amount).toFixed(2).replace('.',',')}`);}
   }
  }
  return res.json({products,categories,tickets:tickets.map(t=>({...t,claimed_by:claimsById.get(t.id)?.admin_id||null,claimed_at:claimsById.get(t.id)?.claimed_at||null,claim_mine:claimsById.get(t.id)?.admin_id===user.id,customer:isSupport?{name:customerProfiles.get(t.user_id)?.name||'Cliente',email:'',avatar_url:customerProfiles.get(t.user_id)?.avatar_url||null}:(customerProfiles.get(t.user_id)||{name:'Cliente',email:'',avatar_url:null}),items:apTicketInfo.has(t.id)?[{name:apTicketInfo.get(t.id),image_url:null}]:itemsByOrder.get(t.order_id)||[]})),orders});
 }
 if(action==='stockList'){
  const productId=String(req.query.productId||'');if(!productId||productId.length>300)return res.status(400).json({error:'Produto inválido'});
  const items=await send(db.from('kaneki_account_stock').select('id,username_hint,status,created_at').eq('product_id',productId).order('created_at',{ascending:false}).limit(500));
  return res.json({items,available:items.filter(x=>x.status==='available').length});
 }
 if(action==='feedbackList'){
  if(!isOwner)return res.status(403).json({error:'Somente o proprietário pode gerenciar avaliações'});
  const rows=await send(db.from('kaneki_ticket_feedback').select('id,ticket_id,order_id,user_id,product_name,rating,comment,is_public,created_at').order('created_at',{ascending:false}).limit(300));
  const ids=[...new Set(rows.map(x=>x.user_id))];const names=new Map();
  await Promise.all(ids.map(async id=>{try{const {data}=await db.auth.admin.getUserById(id);const u=data?.user;names.set(id,{name:String(u?.user_metadata?.full_name||u?.user_metadata?.name||u?.email?.split('@')[0]||'Cliente').slice(0,100),email:u?.email||''})}catch(e){}}));
  return res.json({items:rows.map(x=>({...x,customer:names.get(x.user_id)||{name:'Cliente',email:''}}))});
 }
 if(action==='messages'){
  // Ticket assumido fica inacessível aos outros ADMs.
  const ticketId=String(req.query.ticketId||'');if(!/^[\da-f-]{36}$/i.test(ticketId))return res.status(400).json({error:'Ticket inválido'});
  const {ticket,allowed}=await allowedTicket(ticketId);
  if(!ticket)return res.status(404).json({error:'Ticket não encontrado'});
  if(!allowed)return res.status(403).json({error:'Este ticket já foi assumido por outro administrador'});
  const messages=await send(db.from('kaneki_ticket_messages').select('id,body,sender_id,created_at,file_path').eq('ticket_id',ticketId).order('created_at'));
  const mapped=await Promise.all(messages.map(async m=>{
    let attachments=[];if(m.file_path?.startsWith(ticketId+'/')){
     const {data:link}=await db.storage.from('kaneki-ticket-files').createSignedUrl(m.file_path,180);
     if(link?.signedUrl)attachments=[{url:link.signedUrl,name:m.file_path.split('/').pop().replace(/^[\da-f-]{36}-/i,'')}];
    }
    return {...m,sender_role:m.sender_id===user.id?'admin':'customer',attachments};
  }));
  return res.json({messages:mapped});
 }
 if(req.method!=='POST')return res.status(400).json({error:'Ação inválida'});
 const b=req.body||{};
 if(action==='ticketClaim'){
  const ticketId=String(b.ticketId||'');
  if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(ticketId))return res.status(400).json({error:'Ticket inválido'});
  const {ticket,claim,allowed}=await allowedTicket(ticketId);
  if(!ticket)return res.status(404).json({error:'Ticket não encontrado'});
  if(ticket.status!=='open')return res.status(409).json({error:'Este ticket está encerrado'});
  if(!allowed)return res.status(409).json({error:'Este ticket já foi assumido por outro ADM'});
  if(claim)return res.json({ok:true,claimedBy:claim.admin_id,mine:claim.admin_id===user.id});
  // Chave primária ticket_id garante que dois ADMs não assumam ao mesmo tempo.
  const {error:insertError}=await db.from('kaneki_ticket_claims').insert({ticket_id:ticketId,admin_id:user.id});
  if(insertError&&insertError.code!=='23505')throw insertError;
  const current=await claimFor(ticketId);
  if(!current||current.admin_id!==user.id)return res.status(409).json({error:'Outro administrador assumiu este ticket primeiro'});
  return res.json({ok:true,claimedBy:user.id,mine:true});
 }
 if(action==='saveProduct'){
  const name=String(b.name||'').trim(),category=String(b.category||'').trim(),price=Number(b.price);
  if(!name||name.length>160||!category||category.length>100||!Number.isFinite(price)||price<0||price>1000000)return res.status(400).json({error:'Dados do produto inválidos'});
  const deliveryType=b.delivery_type==='ticket'?'ticket':'account';const row={name,category,delivery_type:deliveryType,infinite_stock:deliveryType==='ticket',price_cents:Math.round(price*100),description:String(b.description||'').slice(0,3000),image_url:String(b.image_url||'').slice(0,2000)||null,is_active:b.is_active!==false};
  const saved=b.id?await send(db.from('products').update(row).eq('id',b.id).select('id')):await send(db.from('products').insert(row).select('id'));
  return res.json({ok:true,id:saved?.[0]?.id||b.id});
 }else if(action==='deleteProduct'){
  if(!b.id)return res.status(400).json({error:'Produto inválido'});
  const old=await send(db.from('products').select('id').eq('id',b.id).maybeSingle());if(!old)return res.status(404).json({error:'Produto não encontrado'});
  await send(db.from('kaneki_account_stock').delete().eq('product_id',b.id));
  await send(db.from('products').delete().eq('id',b.id));
  }else if(action==='stockAdd'){
  const productId=String(b.productId||''),username=String(b.username||'').trim(),password=String(b.password||''),details=String(b.details||'');
  if(!productId||productId.length>300||username.length>300||password.length>1000||details.length>4000)return res.status(400).json({error:'Dados do estoque inválidos'});
  const product=await send(db.from('products').select('id,delivery_type').eq('id',productId).maybeSingle());if(!product)return res.status(404).json({error:'Produto não encontrado'});if(product.delivery_type==='ticket')return res.status(409).json({error:'Este produto utiliza entrega por ticket, não estoque de contas'});
  let fileInfos=[];
  const incoming=b.attachments||[];
  if(!Array.isArray(incoming)||incoming.length>5)return res.status(400).json({error:'Máximo de 5 anexos por entrega'});
  for(const a of incoming){
   if(!a||typeof a.path!=='string'||!a.path.startsWith('deliveries/'+user.id+'/')||a.path.length>250)return res.status(400).json({error:'Anexo inválido'});
   const {data:obj,error:objErr}=await db.storage.from('kaneki-private-deliveries').createSignedUrl(a.path,60);
   if(objErr||!obj?.signedUrl)return res.status(400).json({error:'Arquivo não encontrado no armazenamento privado'});
   const mime=String(a.mime||'');
   const allowed=['image/png','image/jpeg','image/webp','video/mp4','video/webm','application/pdf','text/plain','application/zip'];
   if(!allowed.includes(mime)||Number(a.size||0)>40*1024*1024)return res.status(400).json({error:'Tipo/tamanho de anexo inválido'});
   fileInfos.push({path:a.path,name:String(a.name||'Arquivo').slice(0,100),mime,size:Number(a.size||0)});
  }
  // Compatível com produtos de estoque cadastrados no sistema anterior.
  if(b.attachment){
   const match=/^data:(application\/pdf|text\/plain|application\/zip|image\/png|image\/jpeg|image\/webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.attachment));
   if(!match)return res.status(400).json({error:'Formato antigo de anexo inválido'});
   const bytes=Buffer.from(match[2],'base64');if(!bytes.length||bytes.length>4*1024*1024)return res.status(400).json({error:'Arquivo inválido ou maior que 4 MB'});
   const mime=match[1],ext={'application/pdf':'pdf','text/plain':'txt','application/zip':'zip','image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[mime];
   const path=`deliveries/${user.id}/${randomBytes(16).toString('hex')}.${ext}`;
   const {error}=await db.storage.from('kaneki-private-deliveries').upload(path,bytes,{contentType:mime,upsert:false});if(error)throw Error('Falha ao anexar: '+error.message);
   fileInfos.push({path,name:String(b.filename||'arquivo').slice(0,100),mime,size:bytes.length});
  }
  if(!username&&!password&&!details&&!fileInfos.length)return res.status(400).json({error:'Adicione conteúdo para entrega'});
  const secret=process.env.STOCK_ENCRYPTION_KEY;if(!secret||secret.length<32)return res.status(503).json({error:'Configure STOCK_ENCRYPTION_KEY na Vercel (mínimo 32 caracteres)'});
  const key=createHash('sha256').update(secret).digest(),iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
  const encrypted=Buffer.concat([cipher.update(JSON.stringify({username,password,details,fileInfo:fileInfos[0]||null,fileInfos}),'utf8'),cipher.final()]);
  const payload=Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64');
  await send(db.from('kaneki_account_stock').insert({product_id:productId,username_hint:username?username.slice(0,2)+'***':(fileInfos.length?'📎 Arquivo':'📝 Descrição'),encrypted_data:payload,status:'available'}));
 }else if(action==='stockDelete'){
  const id=String(b.id||'');if(!/^[0-9a-f-]{36}$/i.test(id))return res.status(400).json({error:'Unidade inválida'});
  await send(db.from('kaneki_account_stock').delete().eq('id',id));
 }else if(action==='uploadCategoryIcon'){
  const input=String(b.image||'');const m=/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(input);
  if(!m)return res.status(400).json({error:'Imagem inválida: use PNG, JPG ou WEBP'});
  const bytes=Buffer.from(m[2],'base64');if(!bytes.length||bytes.length>2*1024*1024)return res.status(400).json({error:'Imagem deve ter até 2 MB'});
  const signature=m[1]==='image/png'?bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):m[1]==='image/jpeg'?bytes[0]===255&&bytes[1]===216&&bytes[2]===255:bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP';
  if(!signature)return res.status(400).json({error:'Conteúdo da imagem inválido'});
  const ext={'image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[m[1]];
  const path=`categories/${user.id}/${crypto.randomUUID()}.${ext}`;
  const {error}=await db.storage.from('category-icons').upload(path,bytes,{contentType:m[1],upsert:false,cacheControl:'3600'});
  if(error)throw Error('Falha ao enviar imagem: '+error.message);
  const {data:publicUrl}=db.storage.from('category-icons').getPublicUrl(path);
  return res.json({url:publicUrl.publicUrl});
 }else if(action==='saveCategory'){
  const name=String(b.name||'').trim();if(!name||name.length>100)return res.status(400).json({error:'Nome inválido'});
  const slug=b.slug?String(b.slug).trim():name.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
  if(!slug)return res.status(400).json({error:'Nome inválido'});
  const icon_url=b.icon_url==null||b.icon_url===''?null:String(b.icon_url).trim();if(icon_url&&(!/^https:\/\//i.test(icon_url)||icon_url.length>2000))return res.status(400).json({error:'URL da imagem inválida'});await send(db.from('kaneki_store_categories').upsert({slug,name,color:/^#[\da-f]{6}$/i.test(b.color)?b.color:'#8b5cf6',color_secondary:/^#[\da-f]{6}$/i.test(b.color_secondary)?b.color_secondary:(/^#[\da-f]{6}$/i.test(b.color)?b.color:'#8b5cf6'),icon_url},{onConflict:'slug'}));
 }else if(action==='deleteCategory'){
  const slug=String(b.slug||'');if(!slug||slug==='roblox')return res.status(400).json({error:'Categoria protegida'});
  const count=await send(db.from('products').select('id').eq('category',slug).eq('is_active',true).limit(1));
  if(count.length)return res.status(409).json({error:'Remova ou mova os produtos desta categoria antes'});
  await send(db.from('kaneki_store_categories').delete().eq('slug',slug));
 }else if(action==='reply'){
  const message=String(b.message||'').trim(),ticketId=String(b.ticketId||''),attachments=b.attachments||[];
  if((!message&&!attachments.length)||message.length>5000||!/^[\da-f-]{36}$/i.test(ticketId)||!Array.isArray(attachments)||attachments.length>5)return res.status(400).json({error:'Mensagem inválida'});
  const {ticket:t,allowed}=await allowedTicket(ticketId);
  if(!t)return res.status(404).json({error:'Ticket não encontrado'});
  if(!allowed)return res.status(403).json({error:'Ticket exclusivo de outro ADM'});
  if(t.status!=='open')return res.status(409).json({error:'Ticket encerrado. Reabra para responder.'});
  for(const a of attachments){
   if(typeof a.path!=='string'||!a.path.startsWith(ticketId+'/'+user.id+'/')||a.path.length>300)return res.status(400).json({error:'Anexo inválido'});
   const {data:obj,error:uploadErr}=await db.storage.from('kaneki-ticket-files').createSignedUrl(a.path,60);
   if(uploadErr||!obj?.signedUrl)return res.status(400).json({error:'Anexo não encontrado'});
  }
  const rows=attachments.length?attachments.map((a,i)=>({ticket_id:ticketId,sender_id:user.id,body:i===0?message:'',file_path:a.path})):[{ticket_id:ticketId,sender_id:user.id,body:message}];
  await send(db.from('kaneki_ticket_messages').insert(rows));
 }else if(action==='feedbackPublish'){
  if(!isOwner)return res.status(403).json({error:'Somente o proprietário pode publicar avaliações'});
  if(!/^[\da-f-]{36}$/i.test(String(b.id||''))||typeof b.is_public!=='boolean')return res.status(400).json({error:'Avaliação inválida'});
  await send(db.from('kaneki_ticket_feedback').update({is_public:b.is_public}).eq('id',b.id));
 }else if(action==='ticketStatus'){
  if(!['open','closed'].includes(b.status)||!/^[\da-f-]{36}$/i.test(String(b.ticketId||'')))return res.status(400).json({error:'Status inválido'});
  const access=await allowedTicket(b.ticketId);
  if(!access.ticket)return res.status(404).json({error:'Ticket não encontrado'});
  if(!access.allowed)return res.status(403).json({error:'Ticket exclusivo de outro ADM'});
  await send(db.from('kaneki_tickets').update({status:b.status}).eq('id',b.ticketId));
 }else return res.status(400).json({error:'Ação inválida'});
 return res.json({ok:true});
 }catch(e){console.error('admin',e);return res.status(500).json({error:e.message||'Erro interno'});}
}

async function adminExtrasHandler(req,res){res.setHeader('Cache-Control','no-store');if(!['GET','POST'].includes(req.method))return res.status(405).json({error:'Método inválido'});const {SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY}=process.env;if(!SUPABASE_URL||!SUPABASE_SERVICE_ROLE_KEY)return res.status(503).json({error:'Configure o Supabase na Vercel'});const db=createClient(SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});try{const token=(req.headers.authorization||'').replace(/^Bearer /i,'');if(!token)return res.status(401).json({error:'Sem sessão'});const {data:{user},error}=await db.auth.getUser(token);if(error||!user)return res.status(401).json({error:'Sessão inválida'});const {data:admin,error:ae}=await db.from('kaneki_admins').select('user_id').eq('user_id',user.id).maybeSingle();if(ae||!admin)return res.status(403).json({error:'Acesso restrito'});const act=req.method==='GET'?req.query.action:req.body?.action;const get=async q=>{const {data,error}=await q;if(error)throw error;return data};if(req.method==='GET'){if(act==='settings'){const rows=await get(db.from('kaneki_site_settings').select('key,value'));return res.json({settings:Object.fromEntries(rows.map(x=>[x.key,x.value]))})}if(act==='coupons')return res.json({items:await get(db.from('kaneki_coupons').select('*').order('created_at',{ascending:false}).limit(200))});if(act==='notifications')return res.json({items:await get(db.from('kaneki_notifications').select('*').order('created_at',{ascending:false}).limit(100))});if(['sales','orders','customers'].includes(act)){const rows=await get(db.from('orders').select('*').order('created_at',{ascending:false}).limit(500));const paid=rows.filter(x=>['paid','approved','completed','delivered'].includes(String(x.status).toLowerCase()));const amount=x=>Number(x.total_cents??x.amount_cents??0)||0;if(act==='sales')return res.json({count:rows.length,paid:paid.length,revenue:paid.reduce((n,x)=>n+amount(x),0)});if(act==='orders')return res.json({items:rows});const map=new Map();for(const o of rows){if(!o.user_id)continue;const a=map.get(o.user_id)||{cliente:o.user_id,pedidos:0,total:0};a.pedidos++;if(paid.includes(o))a.total+=amount(o)/100;map.set(o.user_id,a)}return res.json({items:[...map.values()].sort((a,b)=>b.pedidos-a.pedidos)})}return res.status(400).json({error:'Ação inválida'})}const b=req.body||{};if(act==='savePaymentProvider'){const provider=String(b.provider||'');if(!['eclipsepay','purincash'].includes(provider))return res.status(400).json({error:'Provedor de pagamento inválido'});await get(db.from('kaneki_site_settings').upsert({key:'payment_provider',value:provider},{onConflict:'key'}));return res.json({ok:true,provider})}if(act==='saveSettings'){const keys=['store_name','announcement','logo_url','banner_url','primary_color','discord_url'];const rows=keys.map(key=>({key,value:String(b[key]||'').slice(0,500)}));for(const row of rows){if(['logo_url','banner_url','discord_url'].includes(row.key)&&row.value&&!/^https:\/\//i.test(row.value))return res.status(400).json({error:'Use URLs HTTPS'});}await get(db.from('kaneki_site_settings').upsert(rows,{onConflict:'key'}));return res.json({ok:true})}if(act==='saveCoupon'){const code=String(b.code||'').trim().toUpperCase();const percent=Number(b.percent);if(!/^[A-Z0-9_-]{3,32}$/.test(code)||!Number.isInteger(percent)||percent<1||percent>100)return res.status(400).json({error:'Cupom inválido'});const max=b.max_uses?Number(b.max_uses):null;if(max!==null&&(!Number.isInteger(max)||max<1))return res.status(400).json({error:'Limite inválido'});await get(db.from('kaneki_coupons').upsert({code,percent,max_uses:max,expires_at:b.expires_at?new Date(b.expires_at).toISOString():null},{onConflict:'code'}));return res.json({ok:true})}if(act==='addNotification'){const title=String(b.title||'').trim().slice(0,120),body=String(b.body||'').trim().slice(0,2000);if(!title||!body)return res.status(400).json({error:'Preencha os campos'});await get(db.from('kaneki_notifications').insert({title,body,created_by:user.id}));return res.json({ok:true})}return res.status(400).json({error:'Ação inválida'})}catch(e){console.error('admin-extras',e);return res.status(500).json({error:e.message||'Erro interno'})}}

