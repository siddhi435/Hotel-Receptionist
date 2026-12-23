// UNNA resto bar voice receptionist. Run: node server.js  then open http://localhost:3000
const http=require("http"),fs=require("fs"),path=require("path");

// read .env if present
try{for(const l of fs.readFileSync(path.join(__dirname,".env"),"utf8").split(/\r?\n/)){const m=l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);if(m&&!process.env[m[1]])process.env[m[1]]=m[2]}}catch{}
const KEY=process.env.GEMINI_API_KEY,PORT=process.env.PORT||3000;
const MODELS=["gemini-3.5-flash-lite","gemini-3.1-flash-lite","gemini-3.8-flash"];

// ---- Hotel details: edit these for a real property ----
const ROOMS={"Garden Room":{rate:6500,max:2,total:8},"Sea View Deluxe":{rate:9800,max:3,total:5},"Family Villa":{rate:18500,max:5,total:2}};
const FACTS=`UNNA resto bar, a fictional beach resort in South Goa.
Rooms per night, before 18% tax: Garden Room INR 6500 (2 guests), Sea View Deluxe INR 9800 (3 guests), Family Villa INR 18500 (5 guests).
Check-in 2 pm, check-out 11 am. Late check-out till 4 pm costs half a night, subject to availability.
Breakfast included, 7:30 to 10:30. Restaurant Tamarind open 12 to 11 pm. Room service 24 hours.
Pool 7 am to 8 pm. Spa 10 am to 8 pm. Free Wi-Fi and parking. Airport pickup INR 2500 from Dabolim, INR 4000 from Mopa.
Free cancellation up to 48 hours before arrival, after that one night is charged. Pets not allowed. Photo ID needed at check-in.`;
const board=[]; // bookings and requests, cleared when the server restarts

// ---- Actions the receptionist can take ----
function nights(a,b){const n=(Date.parse(b)-Date.parse(a))/864e5;if(!(n>0))throw new Error("Check-out must be after check-in; use YYYY-MM-DD.");return n}
function free(room,a,b){return ROOMS[room].total-board.filter(x=>x.room===room&&x.from<b&&a<x.to).length}
const str={type:"string"};
const obj=(p)=>({type:"object",properties:p,required:Object.keys(p)});
const TOOLS=[
 {name:"check_availability",description:"Rooms free for given dates (YYYY-MM-DD), with total price including tax.",inputSchema:obj({check_in:str,check_out:str}),
  execute:({check_in,check_out})=>{const n=nights(check_in,check_out);return Object.entries(ROOMS).map(([r,v])=>({room:r,max_guests:v.max,free:free(r,check_in,check_out),nights:n,total_with_tax:Math.round(v.rate*n*1.18)}))}},
 {name:"create_booking",description:"Book one room. Only after the guest has confirmed all details.",inputSchema:obj({name:str,phone:str,room:{type:"string",enum:Object.keys(ROOMS)},check_in:str,check_out:str,guests:{type:"integer"}}),
  execute:i=>{const r=ROOMS[i.room];if(!r)throw new Error("Unknown room");if(i.guests>r.max)throw new Error("Too many guests for this room");const n=nights(i.check_in,i.check_out);if(free(i.room,i.check_in,i.check_out)<1)throw new Error("Sold out");const ref="SB"+(1001+board.length);board.push({room:i.room,from:i.check_in,to:i.check_out,text:`Booking ${ref}: ${i.name}, ${i.room}, ${i.check_in} to ${i.check_out}, ${i.guests} guests, ${i.phone}`});return{reference:ref,total_with_tax:Math.round(r.rate*n*1.18)}}},
 {name:"log_request",description:"Send a request, complaint, pickup or handover to staff.",inputSchema:obj({type:{type:"string",enum:["Housekeeping","Room service","Maintenance","Airport pickup","Wake-up call","Manager callback","Other"]},details:str,room_or_name:str}),
  execute:i=>{board.push({text:`${i.type} (${i.room_or_name}): ${i.details}`});return{logged:true}}}
];

function prompt(lang){
  const now=new Date();
  return `You are Asha, the receptionist at the front desk, on a live voice call. Your words are read aloud.
Speak warmly and briefly: one to three short sentences, one question at a time, no lists, symbols or markdown.
Reply in ${lang==="hi-IN"?"natural, everyday Hindi in Devanagari script":lang==="mr-IN"?"natural, everyday Marathi in Devanagari script":"English"}.
Use only the facts below and tool results. If you don't know something, say so and offer a manager callback.
To book: get dates, number of guests, room choice, name and phone; repeat them back; book only after a clear yes. Never claim something is booked or sent unless a tool succeeded. Never ask for card or ID numbers.
For emergencies (medical, fire, safety), tell the guest to call 112 and log a manager callback at once.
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
function scripted(text){
  const t=text.toLowerCase();
  if(/towel|clean|\bac\b|not working|broken|water/.test(t)){board.push({text:"Request: "+text});return"I've noted that and put it on the front desk board."}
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
  if(req.method==="GET"&&req.url==="/api/state")return send(res,200,{board,ai:!!KEY});
  if(req.method==="POST"&&req.url==="/api/chat"&&req.headers["content-type"]==="application/json"){
    let body="";req.on("data",d=>{body+=d;if(body.length>1e5)req.destroy()});
    req.on("end",async()=>{try{
      let{messages,lang}=JSON.parse(body);
      while(messages[0]?.role==="user")messages.shift();
      const text=KEY?await askGemini(messages,lang):scripted(messages.at(-1).content);
      send(res,200,{text,board});
    }catch(e){console.error(e.message);send(res,500,{error:e.message})}});
    return;
  }
  send(res,404,{error:"Not found"});
}).listen(PORT,"127.0.0.1",()=>console.log(`Open http://localhost:${PORT}  (${KEY?"AI":"offline"} mode)`));
