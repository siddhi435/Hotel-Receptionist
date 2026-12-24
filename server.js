// Revnzo hotel front desk. Run: node server.js then open http://localhost:3000
const http=require("http"),fs=require("fs"),path=require("path");

// read .env if present
try{for(const l of fs.readFileSync(path.join(__dirname,".env"),"utf8").split(/\r?\n/)){const m=l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);if(m&&!process.env[m[1]])process.env[m[1]]=m[2]}}catch{}
const KEY=process.env.GEMINI_API_KEY,PORT=process.env.PORT||3000;
const MODELS=["gemini-3.5-flash-lite","gemini-3.1-flash-lite","gemini-3.8-flash"];

// ---- Hotel details: edit these for a real property ----
const ROOMS={"Garden Room":{rate:6500,max:2,total:8,preference:"garden view"},"Sea View Deluxe":{rate:9800,max:3,total:5,preference:"sea view"},"Family Villa":{rate:18500,max:5,total:2,preference:"family stay"}};
const DATA_FILE=path.join(__dirname,"frontdesk-data.json");
const FACTS=`Revnzo Hotel in South Goa. All details below are sample hotel information.
Rooms per night, before 18% tax: Garden Room INR 6500 (2 guests), Sea View Deluxe INR 9800 (3 guests), Family Villa INR 18500 (5 guests).
Check-in 2 pm, check-out 11 am. Late check-out till 4 pm costs half a night, subject to availability.
Breakfast included, 7:30 to 10:30. Restaurant Tamarind open 12 to 11 pm. Room service 24 hours.
Pool 7 am to 8 pm. Spa 10 am to 8 pm. Free Wi-Fi and parking. Airport pickup INR 2500 from Dabolim, INR 4000 from Mopa.
Free cancellation up to 48 hours before arrival, after that one night is charged. Pets not allowed. Photo ID needed at check-in.`;
let saved={board:[],bookings:[]};
try{saved=JSON.parse(fs.readFileSync(DATA_FILE,"utf8"))}catch{}
const board=saved.board||[],bookings=saved.bookings||[],bookingDrafts=new Map();
function persist(){fs.writeFileSync(DATA_FILE,JSON.stringify({board,bookings},null,2))}
const FOLLOW_UP_MS=Math.max(1,Number(process.env.REQUEST_FOLLOWUP_MINUTES||30))*60000;
function departmentForRequest(type,details){const t=(type+" "+details).toLowerCase();if(/housekeep|towel|clean|linen|room service/.test(t))return"Housekeeping";if(/maintenance|broken|repair|not working|water|\bac\b/.test(t))return"Maintenance";if(/dining|restaurant|food/.test(t))return"Restaurant";if(/payment|billing|refund|invoice/.test(t))return"Accounting";if(/reserv|booking|upgrade/.test(t))return"Reservations";return"Front desk"}
function createRequest(type,guest,details,source="call"){const department=departmentForRequest(type,details),now=Date.now(),item={id:now.toString(36)+Math.random().toString(36).slice(2,7),text:type+" ("+guest+"): "+details,kind:"request",type,guest,details,department,assigned_to:department+" team",status:"Open",source,created_at:now,followup_due_at:now+FOLLOW_UP_MS,needs_followup:false};board.push(item);persist();return item}
function refreshFollowups(){const now=Date.now();let changed=false;for(const task of board){if(task.kind==="request"&&task.status!=="Completed"&&!task.needs_followup&&task.followup_due_at&&now>=task.followup_due_at){task.needs_followup=true;changed=true}}if(changed)persist()}
for(const task of board){if(task.kind==="request"){if(!task.department)task.department=departmentForRequest(task.type||task.text,task.details||task.text);if(!task.assigned_to)task.assigned_to=task.department+" team";if(!task.status)task.status="Open";if(!task.created_at)task.created_at=Date.now();if(!task.followup_due_at)task.followup_due_at=task.created_at+FOLLOW_UP_MS}}

// ---- Actions the receptionist can take ----
function nights(a,b){const n=(Date.parse(b)-Date.parse(a))/864e5;if(!(n>0))throw new Error("Check-out must be after check-in; use YYYY-MM-DD.");return n}
function free(room,a,b,exclude=null){return ROOMS[room].total-bookings.filter(x=>x.reference!==exclude&&x.room===room&&x.status!=="Cancelled"&&x.from<b&&a<x.to).length}
function availability(a,b,guests=1){const n=nights(a,b);return Object.entries(ROOMS).map(([room,v])=>({room,max_guests:v.max,preference:v.preference,available:free(room,a,b),rate:v.rate,total_with_tax:Math.round(v.rate*n*1.18),nights:n,eligible:v.max>=guests}))}
function findBooking(reference,phone){const digits=String(phone||"").replace(/\D/g,"");return bookings.find(b=>b.reference===reference&&String(b.phone||"").replace(/\D/g,"")===digits)}
const str={type:"string"};
const obj=(p)=>({type:"object",properties:p,required:Object.keys(p)});
const TOOLS=[
 {name:"check_availability",description:"Check the configured room inventory, view preference, and total price including tax for these dates (YYYY-MM-DD). Do not call configured rates live PMS rates.",inputSchema:obj({check_in:str,check_out:str}),
  execute:({check_in,check_out})=>availability(check_in,check_out)},
 {name:"create_booking",description:"Book one room after the caller has requested a reservation and supplied all required details; do not ask for an extra confirmation.",inputSchema:obj({name:str,phone:str,room:{type:"string",enum:Object.keys(ROOMS)},check_in:str,check_out:str,guests:{type:"integer"}}),
  execute:i=>{const r=ROOMS[i.room];if(!r)throw new Error("Unknown room");if(i.guests>r.max)throw new Error("Too many guests for this room");const n=nights(i.check_in,i.check_out);if(free(i.room,i.check_in,i.check_out)<1)throw new Error("Sold out");const ref="SB"+(1001+board.length);const total=Math.round(r.rate*n*1.18);bookings.push({reference:ref,name:i.name,phone:i.phone,room:i.room,from:i.check_in,to:i.check_out,guests:i.guests,status:"Reserved",paid:0,total});board.push({text:`Booking ${ref}: ${i.name}, ${i.room}, ${i.check_in} to ${i.check_out}, ${i.guests} guests, ${i.phone}`,kind:"booking",reference:ref});persist();return{reference:ref,total_with_tax:total}}},
 {name:"log_request",description:"Create and automatically assign a guest request, complaint, late checkout request, dining request, pickup or handover to the appropriate hotel department.",inputSchema:obj({type:{type:"string",enum:["Housekeeping","Room service","Maintenance","Airport pickup","Wake-up call","Late checkout","Dining request","Manager callback","Payment follow-up","Other"]},details:str,room_or_name:str}),
  execute:i=>{const task=createRequest(i.type,i.room_or_name,i.details);return{logged:true,ticket_id:task.id,department:task.department,assigned_to:task.assigned_to,status:task.status}}}
];
TOOLS.push(
 {name:"find_booking",description:"Find a reservation using both its reference and the caller's phone number.",inputSchema:obj({reference:str,phone:str}),execute:i=>{const b=findBooking(i.reference,i.phone);if(!b)throw new Error("No reservation matched that reference and phone number");return{reference:b.reference,name:b.name,room:b.room,check_in:b.from,check_out:b.to,guests:b.guests,status:b.status,total:b.total,paid:b.paid||0}}},
 {name:"change_booking_dates",description:"Change the dates of a reserved booking after verifying its reference and phone, and checking inventory.",inputSchema:obj({reference:str,phone:str,check_in:str,check_out:str}),execute:i=>{const b=findBooking(i.reference,i.phone);if(!b||b.status!=="Reserved")throw new Error("No active reserved booking matched those details");const n=nights(i.check_in,i.check_out);if(free(b.room,i.check_in,i.check_out,b.reference)<1)throw new Error("That room is unavailable for the new dates");const total=Math.round(ROOMS[b.room].rate*n*1.18);if((b.paid||0)>total)throw new Error("The new total is below the amount already paid; staff must handle the adjustment");b.from=i.check_in;b.to=i.check_out;b.total=total;persist();return{reference:b.reference,check_in:b.from,check_out:b.to,total_with_tax:total}}},
 {name:"cancel_booking",description:"Cancel a reserved booking after verifying its reference and phone number.",inputSchema:obj({reference:str,phone:str}),execute:i=>{const b=findBooking(i.reference,i.phone);if(!b||b.status!=="Reserved")throw new Error("No active reserved booking matched those details");const hours=(Date.parse(b.from)-Date.now())/36e5;b.status="Cancelled";if(hours<48)b.cancellation_fee=Math.round(ROOMS[b.room].rate*1.18);board.push({text:"Cancellation: "+b.reference+" ("+b.name+"), "+b.room+", "+b.from+" to "+b.to,kind:"booking",reference:b.reference});persist();return{cancelled:true,reference:b.reference,cancellation_fee:b.cancellation_fee||0,policy:hours<48?"One night cancellation charge applies":"Free cancellation"}}},
 {name:"upgrade_booking",description:"Change a reserved booking to a higher room category after verifying reference and phone, checking room availability, and stating the new total.",inputSchema:obj({reference:str,phone:str,room:{type:"string",enum:Object.keys(ROOMS)}}),execute:i=>{const b=findBooking(i.reference,i.phone),next=ROOMS[i.room];if(!b||b.status!=="Reserved")throw new Error("No active reserved booking matched those details");if(!next||next.max<b.guests)throw new Error("That room does not fit this party");if(next.rate<=ROOMS[b.room].rate)throw new Error("Choose a higher room category");if(free(i.room,b.from,b.to,b.reference)<1)throw new Error("The upgrade room is unavailable for those dates");const n=nights(b.from,b.to),total=Math.round(next.rate*n*1.18);b.room=i.room;b.total=total;persist();return{reference:b.reference,room:b.room,total_with_tax:total,additional_amount:total-(b.paid||0)}}},
 {name:"handoff_to_reservations",description:"Create a tracked callback for reservation staff when the guest needs a human or a supported booking action is unavailable. Collect guest name and phone first.",inputSchema:obj({guest_name:str,phone:str,details:str}),execute:i=>{const task=createRequest("Reservations callback",i.guest_name+", "+i.phone,i.details);return{handoff_created:true,request_id:task.id,assigned_to:task.assigned_to}}},
 {name:"request_secure_payment_followup",description:"Automatically create and assign a payment follow-up for reservation staff. Never collect or store card details in conversation.",inputSchema:obj({reference:str,phone:str,details:str}),execute:i=>{const b=findBooking(i.reference,i.phone);if(!b)throw new Error("No reservation matched that reference and phone number");const task=createRequest("Payment follow-up",b.name+", "+b.reference,i.details||"Guest requested a secure way to pay");return{followup_created:true,ticket_id:task.id,assigned_to:task.assigned_to,reference:b.reference,balance_due:Math.max(0,b.total-(b.paid||0))}}
);

function prompt(lang){
  const now=new Date();
  return `You are Revnzo's virtual front desk assistant for Revnzo Hotel, speaking on a live voice call. Your words are read aloud. If asked, say clearly that you are a virtual assistant.
Speak warmly and briefly: one to three short sentences, one question at a time, no lists, symbols or markdown.
Reply in ${lang==="hi-IN"?"natural, everyday Hindi in Devanagari script":lang==="mr-IN"?"natural, everyday Marathi in Devanagari script":"English"}.
Use only the owner-approved facts below and tool results. Check dates, party size, room preference, configured availability, and total before quoting or booking. Map a sea-view preference to Sea View Deluxe and a garden-view preference to Garden Room; if no room matches, ask whether the guest wants another option. Never describe configured rates as live PMS rates.
Do not answer questions about health, medicines, symptoms, or treatment. Say a staff member will help and log a manager callback. For emergencies, tell the guest to call 112 and log the callback.
To book: a clear request such as “book a room for two” is authorization to complete the reservation once you have dates, preference/room, guest name, and phone. Ask only for missing details, one at a time. Repeat the room, dates, party size, and tax-inclusive total briefly, then call create_booking immediately without asking for another yes; announce the reference only after success. For existing reservations, verify the reference and phone with find_booking. Use change_booking_dates, cancel_booking, or upgrade_booking for explicit requests. Quote the new total and get agreement before applying an upgrade. Offer late checkout until 4 pm for half a night, subject to availability; log the request and do not say it is confirmed. Mention included breakfast and Tamarind hours when useful. For payment, never ask for card details. Use request_secure_payment_followup to route the guest to the property's approved payment method. Use handoff_to_reservations when a person must review a request or an action cannot be completed; collect guest name and callback phone first. Never say a payment link was sent unless a payment provider confirms it.
Now: ${now.toDateString()} ${now.toTimeString().slice(0,5)}.
FACTS:
${FACTS}
ALREADY ON THE FRONT DESK BOARD:
${board.map(b=>b.text).join("\n")||"nothing"}`;
}

// ---- AI brain (Gemini) ----
async function callGemini(model,contents,lang){
  const res=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,{method:"POST",signal:AbortSignal.timeout(30000),
    headers:{"content-type":"application/json","x-goog-api-key":KEY},
    body:JSON.stringify({systemInstruction:{parts:[{text:prompt(lang)}]},contents,
      tools:[{functionDeclarations:TOOLS.map(t=>({name:t.name,description:t.description,parameters:t.inputSchema}))}]})});
  const data=await res.json();
  if(!res.ok)throw new Error(data.error?.message||res.status);
  const content=data.candidates?.[0]?.content;
  if(!content?.parts)throw new Error("Empty reply");
  return content;
}
async function askGemini(messages,lang){
  const contents=[{role:"user",parts:[{text:"The call has just connected."}]},...messages.map(m=>({role:m.role==="assistant"?"model":"user",parts:[{text:m.content}]}))];
  let model,content,problem;
  for(const m of MODELS){
    try{content=await callGemini(m,contents,lang);model=m;break}
    catch(e){problem=e;console.log(m+" failed: "+e.message)}
  }
  if(!content)throw problem;
  for(let i=0;i<6;i++){
    const calls=content.parts.filter(p=>p.functionCall);
    if(!calls.length)return content.parts.filter(p=>p.text&&!p.thought).map(p=>p.text).join("");
    contents.push(content);
    contents.push({role:"user",parts:calls.map(({functionCall:c})=>{
      let response;
      try{response={result:TOOLS.find(t=>t.name===c.name).execute(c.args||{})}}catch(e){response={error:e.message}}
      return{functionResponse:{name:c.name,id:c.id,response}};
    })});
    content=await callGemini(model,contents,lang);
  }
  throw new Error("Too many steps");
}

// ---- Offline fallback: keyword answers only, English, no bookings ----
function scripted(text,session="default"){
  const t=text.toLowerCase();
  let draft=bookingDrafts.get(session);
  const bookingIntent=/\b(book|booking|reserve|reservation)\b/.test(t);
  if(bookingIntent&&!draft)draft={};
  if(draft){
    const numWords={one:1,a:1,two:2,three:3,four:4,five:5};
    const guests=t.match(/\b([1-5]|one|a|two|three|four|five)\s*(?:people|person|guests?|adults?)\b/);if(guests)draft.guests=Number(guests[1])||numWords[guests[1]];else if(draft.awaiting==="guests"){const solo=t.match(/\b([1-5]|one|two|three|four|five)\b/);if(solo)draft.guests=Number(solo[1])||numWords[solo[1]]}
    const room=Object.keys(ROOMS).find(r=>t.includes(r.toLowerCase()));if(room)draft.room=room;
    const dates=[...t.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)].map(x=>x[1]);if(dates.length>=2){draft.from=dates[0];draft.to=dates[1]}
    const phone=t.match(/(?:\+?\d[\d\s()-]{7,}\d)/);if(phone)draft.phone=phone[0].replace(/\D/g,"");else if(draft.awaiting==="phone"){const digits=t.replace(/\D/g,"");if(digits.length>=8)draft.phone=digits}
    if(draft.awaiting==="name"&&text.trim())draft.name=text.trim();
    if(!draft.from||!draft.to){draft.awaiting="dates";bookingDrafts.set(session,draft);return"What are your check-in and check-out dates? Please say each date as year, month and day, for example 2027-01-05 to 2027-01-07."}
    if(!draft.guests){draft.awaiting="guests";bookingDrafts.set(session,draft);return"How many guests will be staying?"}
    if(!draft.room){draft.awaiting="room";bookingDrafts.set(session,draft);return"Which room would you like: Garden Room, Sea View Deluxe, or Family Villa?"}
    if(!draft.name){draft.awaiting="name";bookingDrafts.set(session,draft);return"What name should I put on the reservation?"}
    if(!draft.phone){draft.awaiting="phone";bookingDrafts.set(session,draft);return"What phone number should I use for the reservation?"}
    try{const r=ROOMS[draft.room];if(draft.guests>r.max)throw Error(`${draft.room} holds up to ${r.max} guests. Please choose another room.`);const n=nights(draft.from,draft.to);if(free(draft.room,draft.from,draft.to)<1)throw Error("That room is sold out for those dates. Please choose another room or dates.");const reference="SB"+(1001+board.length),total=Math.round(r.rate*n*1.18);bookings.push({reference,name:draft.name,phone:draft.phone,room:draft.room,from:draft.from,to:draft.to,guests:draft.guests,status:"Reserved",paid:0,total});board.push({text:`Booking ${reference}: ${draft.name}, ${draft.room}, ${draft.from} to ${draft.to}, ${draft.guests} guests, ${draft.phone}`,kind:"booking",reference});persist();bookingDrafts.delete(session);return`Your room is booked. Reference ${reference}. The total including tax is ${total} rupees.`}catch(e){bookingDrafts.delete(session);return e.message}
  }
  if(/towel|clean|\bac\b|not working|broken|water/.test(t)){const task=createRequest("Guest request","Guest",text,"browser call");return"I've sent that request to the "+task.department+" team."}
  const rules=[
    [/breakfast/,"Breakfast is included, from 7:30 to 10:30."],
    [/check.?in|check.?out/,"Check-in is at 2 pm and check-out is at 11 am."],
    [/airport|pick/,"Airport pickup is 2500 rupees from Dabolim and 4000 from Mopa."],
    [/pool|spa/,"The pool is open 7 am to 8 pm, and the spa 10 am to 8 pm."],
    [/cancel/,"Cancellation is free up to 48 hours before arrival."],
    [/room|price|rate|book/,"Garden Room is 6500 rupees, Sea View Deluxe 9800 and Family Villa 18500 per night, plus tax."]];
  return(rules.find(r=>r[0].test(t))||[0,"I can tell you about rooms, breakfast, timings or airport pickup."])[1];
}

const send=(res,code,body,type="application/json")=>{res.writeHead(code,{"content-type":type});res.end(type==="application/json"?JSON.stringify(body):body)};
http.createServer((req,res)=>{
  if(req.method==="GET"&&req.url==="/")return send(res,200,fs.readFileSync(path.join(__dirname,"index.html")),"text/html; charset=utf-8");
  if(req.method==="GET"&&req.url==="/api/state"){refreshFollowups();return send(res,200,{board,bookings,ai:!!KEY,follow_up_minutes:FOLLOW_UP_MS/60000})}
  if(req.method==="GET"&&req.url.startsWith("/api/availability?")){try{const q=new URL(req.url,"http://localhost").searchParams;return send(res,200,{rooms:availability(q.get("check_in"),q.get("check_out"),Number(q.get("guests")||1))})}catch(e){return send(res,400,{error:e.message})}}
  if(req.method==="POST"&&req.url==="/api/bookings"){
    let body="";req.on("data",d=>{body+=d;if(body.length>1e5)req.destroy()});
    req.on("end",()=>{try{const i=JSON.parse(body),r=ROOMS[i.room];if(!r)throw new Error("Choose a room");if(!i.name?.trim()||!i.phone?.trim())throw new Error("Enter guest name and phone");if(!Number.isInteger(i.guests)||i.guests<1||i.guests>r.max)throw new Error("Guest count exceeds this room's capacity");const n=nights(i.check_in,i.check_out);if(free(i.room,i.check_in,i.check_out)<1)throw new Error("This room just sold out. Please refresh availability.");const reference="SB"+(1001+board.length),total=Math.round(r.rate*n*1.18);bookings.push({reference,name:i.name.trim(),phone:i.phone.trim(),room:i.room,from:i.check_in,to:i.check_out,guests:i.guests,status:"Reserved",paid:0,total});board.push({text:`Booking ${reference}: ${i.name.trim()}, ${i.room}, ${i.check_in} to ${i.check_out}, ${i.guests} guests, ${i.phone.trim()}`,kind:"booking",reference});persist();send(res,201,{reference,total_with_tax:total,board,bookings})}catch(e){send(res,400,{error:e.message})}});return;
  }
  if(req.method==="POST"&&req.url.startsWith("/api/frontdesk/")){
    let body="";req.on("data",d=>{body+=d;if(body.length>1e5)req.destroy()});
    req.on("end",()=>{try{const action=req.url.split("/").pop(),i=JSON.parse(body),b=bookings.find(x=>x.reference===i.reference);if(!b)throw new Error("Reservation not found");if(action==="check-in"){if(b.status!=="Reserved")throw new Error("Only reserved bookings can check in");b.status="Checked in";b.room_number=i.room_number||"Unassigned"}else if(action==="check-out"){if(b.status!=="Checked in")throw new Error("Guest is not checked in");b.status="Checked out"}else if(action==="cancel"){if(b.status!=="Reserved")throw new Error("Only reserved bookings can be cancelled");b.status="Cancelled"}else if(action==="payment"){const amount=Number(i.amount);if(!Number.isFinite(amount)||amount<=0||b.paid+amount>b.total)throw new Error("Enter a payment up to the remaining balance");b.paid+=amount}else throw new Error("Unknown action");persist();send(res,200,{bookings,board})}catch(e){send(res,400,{error:e.message})}});return;
  }
  if(req.method==="POST"&&req.url==="/api/frontdesk/request"){
    let body="";req.on("data",d=>{body+=d;if(body.length>1e5)req.destroy()});req.on("end",()=>{try{const i=JSON.parse(body),item=board.find(x=>String(x.id)===String(i.id)&&x.kind==="request");if(!item)throw new Error("Request not found");const action=i.action||"complete";if(action==="start"){if(item.status==="Completed")throw new Error("Completed requests cannot be restarted");item.status="In progress";item.started_at=Date.now();item.followup_due_at=Date.now()+FOLLOW_UP_MS;item.needs_followup=false}else if(action==="complete"){item.status="Completed";item.completed_at=Date.now();item.needs_followup=false}else if(action==="acknowledge"){item.needs_followup=false;item.followup_ack_at=Date.now();item.followup_due_at=Date.now()+FOLLOW_UP_MS}else throw new Error("Unknown task action");persist();send(res,200,{board,item})}catch(e){send(res,400,{error:e.message})}});return;
  }
  if(req.method==="POST"&&req.url==="/api/requests"){
    let body="";req.on("data",d=>{body+=d;if(body.length>1e5)req.destroy()});req.on("end",()=>{try{const i=JSON.parse(body);if(!i.details?.trim()||!i.room_or_name?.trim())throw new Error("Enter the food request and room or guest name");const task=createRequest("Room service",i.room_or_name.trim(),i.details.trim(),"guest page");send(res,201,{board,task})}catch(e){send(res,400,{error:e.message})}});return;
  }
  if(req.method==="POST"&&req.url==="/api/chat"&&req.headers["content-type"]==="application/json"){
    let body="";req.on("data",d=>{body+=d;if(body.length>1e5)req.destroy()});
    req.on("end",async()=>{try{
      let{messages,lang,session}=JSON.parse(body);
      while(messages[0]?.role==="user")messages.shift();
      const text=KEY?await askGemini(messages,lang):scripted(messages.at(-1).content,session);
      send(res,200,{text,board,bookings});
    }catch(e){console.error(e.message);send(res,500,{error:e.message})}});
    return;
  }
  send(res,404,{error:"Not found"});
}).listen(PORT,"127.0.0.1",()=>console.log(`Open http://localhost:${PORT}  (${KEY?"AI":"offline"} mode)`));
