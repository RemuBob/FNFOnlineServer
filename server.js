const http = require("node:http");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT || 3000);
const PROTOCOL = 24;
const sessions = new Map();
const accounts = new Map();
const queue = [];
const rooms = new Map();

function id() { return crypto.randomBytes(18).toString("hex"); }
function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type"
  });
  res.end(body);
}
function cleanName(v) { return String(v || "").trim(); }
function push(client, msg) { if (client && msg) client.inbox.push(msg); }
function removeFromQueue(c) {
  const i = queue.indexOf(c);
  if (i >= 0) queue.splice(i, 1);
}
function endMatch(c, other) {
  if (c) { c.match = null; push(c, {t:"opponent_left"}); }
  if (other) { other.match = null; push(other, {t:"opponent_left"}); }
}
function makeMatch(a, b, mode) {
  const matchId = id();
  a.match = matchId; b.match = matchId;
  const base = {id:matchId, mode:mode || "normal"};
  push(a, {t:"match", match:{...base, side:"bf", opponent:b.name}});
  push(b, {t:"match", match:{...base, side:"dad", opponent:a.name}});
}
function handleMessage(c, m) {
  if (!m || typeof m.t !== "string") return;
  switch (m.t) {
    case "hello": {
      if (Number(m.protocol) !== PROTOCOL) { push(c,{t:"error",code:"protocol",msg:"protocol mismatch"}); return; }
      c.name = cleanName(m.name) || "Player";
      c.token = String(m.token || "");
      push(c,{t:"welcome",name:c.name,owner:false});
      break;
    }
    case "queue": {
      removeFromQueue(c);
      const other = queue.find(x => x !== c && !x.match && x.mode === (m.mode || "normal"));
      if (other) { removeFromQueue(other); makeMatch(other,c,m.mode); }
      else { c.mode = m.mode || "normal"; queue.push(c); push(c,{t:"queued",count:queue.length,party:false}); }
      break;
    }
    case "cancel":
    case "leave":
      removeFromQueue(c);
      if (c.match) {
        const other = [...sessions.values()].find(x => x !== c && x.match === c.match);
        endMatch(c,other);
      }
      break;
    case "relay": {
      const other = [...sessions.values()].find(x => x !== c && c.match && x.match === c.match);
      if (other) push(other,{t:"relay",data:m.data,slot:m.slot});
      break;
    }
    case "create_room": {
      const code = String(m.code || "").toUpperCase().slice(0,5);
      if (!code) { push(c,{t:"error",code:"room",msg:"invalid room code"}); break; }
      rooms.set(code,{owner:c, members:[c], rules:m.rules || {}});
      c.room = code;
      push(c,{t:"room_created",code});
      push(c,{t:"lobby",code,owner:c.name,members:[c.name],rules:m.rules || {}});
      break;
    }
    case "join_room": {
      const code = String(m.code || "").toUpperCase().slice(0,5), room = rooms.get(code);
      if (!room) { push(c,{t:"error",code:"room",msg:"room not found"}); break; }
      if (room.members.length >= 4) { push(c,{t:"error",code:"room",msg:"room is full"}); break; }
      room.members.push(c); c.room = code;
      for (const member of room.members) push(member,{t:"lobby",code,owner:room.owner.name,members:room.members.map(x=>x.name),rules:room.rules});
      break;
    }
    case "start_room": {
      const room = rooms.get(c.room);
      if (!room || room.owner !== c) { push(c,{t:"error",code:"room",msg:"not room owner"}); break; }
      if (room.members.length < 2) { push(c,{t:"error",code:"room",msg:"need another player"}); break; }
      const members = room.members.slice();
      for (let i=0;i<members.length;i++) for (let j=i+1;j<members.length;j++) makeMatch(members[i],members[j],"normal");
      break;
    }
    case "bye":
      removeFromQueue(c);
      if (c.match) {
        const other = [...sessions.values()].find(x => x !== c && x.match === c.match);
        endMatch(c,other);
      }
      sessions.delete(c.sid);
      break;
    default:
      push(c,{t:"error",code:"unsupported",msg:"This replacement server currently supports basic login, queueing, rooms and gameplay relay only."});
  }
}
const server = http.createServer((req,res) => {
  if (req.method === "OPTIONS") return send(res,204,{});
  if (req.method === "GET" && req.url === "/") return send(res,200,{ok:true,name:"FNF Online replacement",protocol:PROTOCOL});
  if (req.method !== "POST") return send(res,404,{error:"not found"});
  let raw = "";
  req.on("data", chunk => { raw += chunk; if (raw.length > 2e6) req.destroy(); });
  req.on("end", () => {
    let body;
    try { body = JSON.parse(raw || "{}"); } catch { return send(res,400,{error:"invalid json"}); }
    if (req.url === "/auth") {
      if (Number(body.protocol) !== PROTOCOL) return send(res,200,{ok:false,error:"protocol mismatch"});
      const name = cleanName(body.name), password = String(body.password || "");
      if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) return send(res,200,{ok:false,error:"name must be 3-16 letters/numbers"});
      if (password.length < 4 || password.length > 100) return send(res,200,{ok:false,error:"password must be at least 4 characters"});
      const key = name.toLowerCase();
      let account = accounts.get(key);
      const hash = crypto.createHash("sha256").update(password).digest("hex");
      if (account && account.hash !== hash) return send(res,200,{ok:false,error:"wrong password"});
      if (!account) { account = {name,hash,token:id()}; accounts.set(key,account); }
      return send(res,200,{ok:true,name:account.name,token:account.token});
    }
    if (req.url === "/poll") {
      let c = body.sid ? sessions.get(body.sid) : null;
      if (!c) {
        c = {sid:id(),name:"Player",inbox:[],match:null,room:null,mode:"normal"};
        sessions.set(c.sid,c);
      }
      for (const m of Array.isArray(body.out) ? body.out : []) handleMessage(c,m);
      const msgs = c.inbox.splice(0);
      return send(res,200,{sid:c.sid,msgs,now:Date.now()});
    }
    return send(res,404,{error:"not found"});
  });
});
server.listen(PORT,"0.0.0.0",() => console.log(`FNF Online replacement listening on ${PORT}`));
