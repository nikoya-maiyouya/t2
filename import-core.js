/* ──────────────────────────────────────────────────────────────
   T2 混合导入核心层 · Interchange v1 (T2 版)
   ──────────────────────────────────────────────────────────────
   一个入口: adapt(input) → 统一文档
   { from, bad, badLines, dropped, warnings,
     sessions: [ { id, title, createdAt, cwd, meta,
                    turns: [ { user:{text,at}, asst:{text,reasoning},
                               trace:[ {kind,name,args,result,state,ms,hidden} ] } ] } ] }

   三个来源只做"翻译"，聚合 / 过滤 / 去重 / 分气泡 / 排序全在公共层 normalize。
   - dsh      : JSONL 事件流（已有基线，不许退化）
   - deepseek : 手机端 conversations.json，顶层数组，mapping 消息树
   - archive  : chat-demo 自有归档 v3，单卷 ZIP32（manifest + 会话 JSON + 索引 + 图片原件）

   错误统一抛 ImportError，带 code：
   ZIP64 / ENCRYPTED / NAME_NOT_UTF8 / METHOD_UNSUPPORTED /
   MANIFEST_NOT_FIRST / FORMAT_VERSION / ARCHIVE_INCOMPLETE / BAD_ZIP
   ────────────────────────────────────────────────────────────── */

(function(global){
"use strict";

var RESULT_CAP = 800;          // tool/result 入库截断（全文另存检索库）
var BAD_LINE_CAP = 50;

/* ══ 错误类型 ════════════════════════════════════════════════ */

function ImportError(code, message){
  this.name = "ImportError";
  this.code = code;
  this.message = message || code;
  if (Error.captureStackTrace) Error.captureStackTrace(this, ImportError);
}
ImportError.prototype = Object.create(Error.prototype);
ImportError.prototype.constructor = ImportError;

function fail(code, message){ throw new ImportError(code, message); }

/* ══ 公共小工具 ══════════════════════════════════════════════ */

function toU8(input){
  if (input == null) return new Uint8Array(0);
  if (input instanceof Uint8Array) return input;
  if (typeof ArrayBuffer !== "undefined" && input instanceof ArrayBuffer) return new Uint8Array(input);
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input && input.buffer instanceof ArrayBuffer){
    return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength || 0);
  }
  return new Uint8Array(input);
}

function blocksToText(blocks){
  if (typeof blocks === "string") return blocks;
  if (!Array.isArray(blocks)) return "";
  return blocks.map(function(b){
    if (!b) return "";
    if (typeof b === "string") return b;
    if (b.type === "text" && typeof b.text === "string") return b.text;
    if (typeof b.text === "string") return b.text;
    return "";
  }).filter(Boolean).join("\n");
}

function cap(s, n){
  s = String(s == null ? "" : s);
  n = n || RESULT_CAP;
  return s.length > n ? s.slice(0, n) + "\n…（另有 " + (s.length - n) + " 字，已存检索库）" : s;
}

function ts(v){
  if (v == null) return 0;
  if (typeof v === "number") return v;
  var n = Date.parse(v);
  return isNaN(n) ? 0 : n;
}

function joinText(list){
  var out = [], seen = {};
  for (var i = 0; i < list.length; i++){
    var t = String(list[i] || "").trim();
    if (!t || seen[t]) continue;
    seen[t] = 1;
    out.push(t);
  }
  return out.join("\n\n");
}

function emptyDoc(from){
  return { from: from, bad: 0, badLines: [], dropped: {}, warnings: [], sessions: [] };
}

function bump(dropped, type){
  if (!type) type = "missingType";
  dropped[type] = (dropped[type] || 0) + 1;
}

function isPlainObject(v){
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/* ══ 来源 A: dsh 事件流（JSONL，ZIP 内为明文） ═══════════════
   实测 557 事件 → 5 对气泡。三条硬规则：
   1) user/message 必须按 source.kind === "user" 过滤（13 条里只有 5 条是人说的）
   2) assistant/message 内的 tool-call 块与独立 tool/call 事件 97:97 重复 → 取事件
   3) agent/inbox/spliced 与 user/message 重复 → 不进气泡 */

function parseDsh(text, hint){
  var lines = String(text).split(/\r?\n/), bad = 0, badLines = [];
  var meta = {}, turns = [], cur = null, calls = {}, pending = [];
  var asstBuf = [];   // 当前 step 的 {kind,text,step}

  function openTurn(at, turnNo){
    cur = { no: turnNo, user: null, asst: [], trace: [], at: at };
    asstBuf = [];
    turns.push(cur);
    return cur;
  }

  /* 一个 turn 只留一段正文：最后一步的 text 是收尾回复，前面几步的 text
     是过程叙述。全拼进气泡会读起来是碎的，全丢又丢了信息，
     所以前面的按事件序做成 trace 里的 note 行，可展开。 */
  function finalizeTurn(){
    if (!cur) return;
    var texts = asstBuf.filter(function(b){ return b.kind === "text" && String(b.text || "").trim(); });
    var reason = asstBuf.filter(function(b){ return b.kind === "reasoning" && String(b.text || "").trim(); });
    if (reason.length){
      cur.asst.push({ kind: "reasoning", text: joinText(reason.map(function(b){ return b.text; })) });
    }
    if (texts.length){
      var last = texts[texts.length - 1];
      cur.asst.push({ kind: "text", text: String(last.text).trim() });
      for (var q = 0; q < texts.length - 1; q++){
        cur.trace.push({
          kind: "note", name: "过程", args: "", result: cap(texts[q].text), state: "ok",
          ms: 0, o: texts[q].o, step: texts[q].step, hidden: false
        });
      }
    }
    cur.trace.sort(function(a, b){ return (a.o == null ? 1e12 : a.o) - (b.o == null ? 1e12 : b.o); });
    for (var z = 0; z < cur.trace.length; z++) delete cur.trace[z].o;
    asstBuf = [];
  }

  for (var i = 0; i < lines.length; i++){
    var line = lines[i];
    if (!line.trim()) continue;
    var e;
    try { e = JSON.parse(line); }
    catch (err){ bad++; if (badLines.length < BAD_LINE_CAP) badLines.push(i + 1); continue; }

    var d = e.data || {};
    switch (e.type){
      case "session":
        meta = { id: e.id, cwd: e.cwd, createdAt: e.createdAt, version: e.version, preset: e.agentPreset };
        break;

      case "permission/preset":
      case "sandbox/mode":
      case "approval/policy":
        meta[e.type] = d.mode || d.preset || d.policy || d.value || "";
        break;

      case "session/title":
        if (d.title) meta.title = d.title;
        break;

      case "turn/start":
        openTurn(e.time, d.turn);
        break;

      case "user/message": {
        var kind = (d.source && d.source.kind) || "user";
        if (kind !== "user") break;               // ← 规则 1
        var t = blocksToText(d.content);
        if (!cur) openTurn(e.time, 0);
        finalizeTurn();                            // 先把上一轮收尾
        if (!cur.user) cur.user = { text: t, at: e.time, at2: kind };
        else cur.user.text = joinText([cur.user.text, t]);
        break;
      }

      case "assistant/message": {
        if (!cur) break;
        var blocks = (d.message && d.message.content) || [];
        for (var j = 0; j < blocks.length; j++){
          var b = blocks[j];
          if (b.type === "reasoning") asstBuf.push({ kind: "reasoning", text: b.text, step: d.step, o: i });
          else if (b.type === "text") asstBuf.push({ kind: "text", text: b.text, step: d.step, o: i });
          // b.type === "tool-call" 一律忽略（规则 2）
        }
        break;
      }

      case "step/start":
      case "step/end":
        break;   // 不在这里收尾：一个 turn 只产一段正文

      case "tool/call": {
        var st = {
          kind: "tool", id: d.callId, name: d.name || "tool",
          args: typeof d.arguments === "string" ? d.arguments : JSON.stringify(d.arguments || {}),
          result: "", state: "ok", ms: 0, step: d.step, at: e.time, o: i, hidden: false
        };
        calls[st.id] = st;
        if (!cur) openTurn(e.time, d.turn || 0);
        cur.trace.push(st);                        // 规则 2：以事件为准，信息最全
        break;
      }

      case "tool/result": {
        var cid = d.toolCallId || (d.message && d.message.source && d.message.source.callId);
        var out = blocksToText(d.message && d.message.content);
        var target = calls[cid];
        if (target){
          target.result = cap(out);
          target.state = d.isError ? "err" : "ok";
          target.ms = Math.max(0, (e.time || 0) - (target.at || 0));
          delete target.at;
        } else if (cur){
          cur.trace.push({ kind: "tool", id: cid || "", name: "工具结果", args: "",
                           result: cap(out), state: d.isError ? "err" : "ok", ms: 0, o: i, orphan: true });
        }
        break;
      }

      case "todo/write":
        if (cur && d.todos && d.todos.length){
          cur.trace.push({
            kind: "todo",
            name: "待办",
            args: JSON.stringify(d.todos.map(function(x){ return x.content; })),
            result: d.todos.map(function(x){ return (x.status === "completed" ? "✓ " : "○ ") + x.content; }).join("\n"),
            state: "ok", ms: 0, hidden: true
          });
        }
        break;

      case "deliverables/presented":
        if (cur && d.files && d.files.length){
          cur.trace.push({
            kind: "artifact", name: "交付物", args: "", state: "ok", ms: 0,
            result: d.files.map(function(f){ return f.path + (f.description ? " —— " + f.description : ""); }).join("\n")
          });
        }
        break;

      case "agent/inbox/spliced":
        // 规则 3：与 user/message 重复，不进气泡
        break;

      case "turn/end":
        finalizeTurn();
        if (cur && d.reason && d.reason.kind && cur.at){
          cur.endReason = d.reason.kind;
        }
        cur = null;   // 防下一事件串到旧 turn
        break;

      default: break;
    }
  }
  finalizeTurn();

  var clean = normalize(turns, meta);
  return {
    from: "dsh",
    bad: bad,
    badLines: badLines,
    dropped: {},
    warnings: [],
    sessions: [{
      id: meta.id || hint || "dsh",
      title: meta.title || "",
      createdAt: meta.createdAt || 0,
      cwd: meta.cwd || "",
      meta: { cwd: meta.cwd, permission: meta["permission/preset"], sandbox: meta["sandbox/mode"], approval: meta["approval/policy"] },
      turns: clean
    }]
  };
}

/* ══ 来源 B: DeepSeek 手机端 conversations.json ═══════════════
   [ chat, chat, ... ]，每项 { id, title, inserted_at, updated_at, mapping }
   mapping 是树（键为消息 id），无 role 字段，按 fragment.type 推。
   无 current_node，主线取「inserted_at 最晚的叶子」向上回溯。 */

function pickMainPath(mapping){
  var ids = Object.keys(mapping || {});
  if (!ids.length) return [];
  function kids(id){
    return ((mapping[id] && mapping[id].children) || []).filter(function(c){ return !!mapping[c]; });
  }
  var leaves = ids.filter(function(id){ return kids(id).length === 0; });
  if (!leaves.length) leaves = ids.slice();
  leaves.sort(function(a, b){ return msgTs(mapping[b]) - msgTs(mapping[a]); });

  var path = [], seen = {}, id = leaves[0];
  while (id && mapping[id] && !seen[id]){
    seen[id] = 1;
    path.push(id);
    id = mapping[id].parent;
  }
  return path.reverse();
}

function msgTs(node){
  var m = node && node.message;
  return m ? ts(m.inserted_at || m.created_at) : 0;
}

function fragText(content){
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)){
    return content.map(function(c){
      if (typeof c === "string") return c;
      if (!c) return "";
      if (typeof c.text === "string") return c.text;
      if (typeof c.content === "string") return c.content;
      return "";
    }).filter(Boolean).join("\n");
  }
  if (typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}

function parseOneChat(chat, idx, dropped){
  if (!isPlainObject(chat) || !isPlainObject(chat.mapping)){
    fail("BAD_CHAT", "mapping 不是对象");
  }
  var mapping = chat.mapping;
  var path = pickMainPath(mapping);
  var turns = [], cur = null, branches = 0;

  // 记录分支数：mapping 里出现过的叶子数减一
  var leafCount = Object.keys(mapping).filter(function(id){
    return (((mapping[id] || {}).children || []).filter(function(c){ return !!mapping[c]; })).length === 0;
  }).length;
  branches = Math.max(0, leafCount - 1);

  for (var i = 0; i < path.length; i++){
    var node = mapping[path[i]];
    var msg = node && node.message;
    if (!msg || !Array.isArray(msg.fragments) || !msg.fragments.length) continue;

    var frags = msg.fragments;
    var isReq = frags.some(function(f){ return f && f.type === "REQUEST"; });

    if (isReq){
      var utext = frags.filter(function(f){ return f && f.type === "REQUEST"; })
                       .map(function(f){ return fragText(f.content); }).filter(Boolean);
      cur = { user: { text: joinText(utext), at: msgTs(node) }, asst: [], trace: [], at: msgTs(node) };
      turns.push(cur);
      // REQUEST 里若夹带非文字（图片链接），仍按 fragment 类型分派计数
      var extra = frags.filter(function(f){ return f && f.type !== "REQUEST" && f.type !== "RESPONSE"; });
      extra.forEach(function(f){ handleFrag(f, cur, dropped); });
      continue;
    }

    if (!cur){ cur = { user: null, asst: [], trace: [], at: msgTs(node) }; turns.push(cur); }  // 会话被截断时兜底
    frags.forEach(function(f){ handleFrag(f, cur, dropped); });
  }

  return {
    id: chat.id || ("ds-" + idx),
    title: (typeof chat.title === "string" ? chat.title : "").trim(),
    createdAt: ts(chat.inserted_at || chat.created_at),
    updatedAt: ts(chat.updated_at),
    meta: { branches: branches },
    turns: normalize(turns, {})
  };
}

function handleFrag(f, cur, dropped){
  if (!f || !f.type){ bump(dropped); return; }
  switch (f.type){
    case "RESPONSE":
      var t = fragText(f.content);
      if (t) cur.asst.push({ kind: "text", text: t });
      break;
    case "THINK":
      var r = fragText(f.content);
      if (r) cur.asst.push({ kind: "reasoning", text: r });
      break;
    case "SEARCH":
    case "TOOL_SEARCH":
      var res = Array.isArray(f.results) ? f.results : [];
      cur.trace.push({
        kind: "search",
        name: f.type === "SEARCH" ? "联网检索" : "工具检索",
        args: fragText(f.content),
        result: cap(res.map(function(x){
          return (x && x.title ? x.title : "") + (x && x.url ? "\n" + x.url : "");
        }).filter(Boolean).join("\n\n")),
        state: res.length ? "ok" : "err",
        ms: 0
      });
      break;
    case "TOOL_OPEN":
      bump(dropped, "toolOpen");     // 无有效信息，丢
      break;
    case "REQUEST":
      break;
    default:
      // 未知 / 未映射类型：计数上报，不进气泡、不写 note 占位
      bump(dropped, f.type);
      break;
  }
}

function parseConversations(obj, hint){
  var doc = emptyDoc("deepseek");
  doc.hint = hint;
  var arr;
  if (Array.isArray(obj)) arr = obj;
  else if (obj && Array.isArray(obj.conversations)) arr = obj.conversations;
  else if (obj && obj.mapping) arr = [obj];
  else {
    doc.warnings.push("顶层既不是数组，也不是 {conversations:[...]} 或单会话 mapping");
    return doc;
  }
  for (var i = 0; i < arr.length; i++){
    try {
      doc.sessions.push(parseOneChat(arr[i], i, doc.dropped));
    } catch (e){
      doc.bad++;
      if (doc.badLines.length < BAD_LINE_CAP) doc.badLines.push(i);
      doc.warnings.push("会话 #" + i + " 结构性损坏，已跳过：" + ((e && e.message) || e));
    }
  }
  return doc;
}

/* ══ ZIP 解压（单卷 ZIP32，STORE / DEFLATE；不解 zstd，不引第三方库） ══ */

var CRC_TABLE = null;
function crc32(bytes){
  if (!CRC_TABLE){
    CRC_TABLE = new Uint32Array(256);
    for (var i = 0; i < 256; i++){
      var c = i;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      CRC_TABLE[i] = c >>> 0;
    }
  }
  var crc = 0xffffffff;
  for (var j = 0; j < bytes.length; j++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[j]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function decodeName(raw, flags){
  var utf8 = !!(flags & 0x0800);
  if (!utf8){
    for (var i = 0; i < raw.length; i++){
      if (raw[i] > 0x7f) fail("NAME_NOT_UTF8", "条目名含非 ASCII 字节且未置 UTF-8 标志位");
    }
  }
  var text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch (e){
    fail("NAME_NOT_UTF8", "条目名不是合法 UTF-8");
  }
  if (text.normalize) text = text.normalize("NFC");
  return { name: text, utf8: utf8 };
}

/* 解析 extra 字段：出现 ZIP64 扩展头(0x0001) 即拒绝 */
function checkExtra(extra){
  var p = 0;
  while (p + 4 <= extra.length){
    var tag = extra[p] | (extra[p + 1] << 8);
    var size = extra[p + 2] | (extra[p + 3] << 8);
    if (tag === 0x0001) fail("ZIP64", "归档使用了 ZIP64 扩展，本导入仅支持单卷 ZIP32");
    p += 4 + size;
    if (p > extra.length) fail("BAD_ZIP", "extra 字段越界");
  }
}

/* 把解压返回值规整成独立 Uint8Array：若是落在更大内存上的视图
   （byteOffset 非 0 或 buffer 容量大于长度），拷贝一份，保证 length/buffer 一致。 */
function asBytes(v){
  var u = toU8(v);
  if (u.byteOffset !== 0 || u.buffer.byteLength !== u.length){
    var copy = new Uint8Array(u.length);
    copy.set(u);
    return copy;
  }
  return u;
}

async function inflateRaw(data, opts){
  var input = new Uint8Array(data);   // 自有拷贝，byteOffset 归零
  if (opts && typeof opts.decompress === "function"){
    // 注入签名：decompress(compressed: Uint8Array) => Uint8Array | Buffer
    // （raw deflate，等价 zlib.inflateRawSync / wbits=-15）
    return asBytes(opts.decompress(input));
  }
  if (typeof DecompressionStream !== "undefined"){
    var ds = new DecompressionStream("deflate-raw");
    var stream = new Blob([input]).stream().pipeThrough(ds);
    var reader = stream.getReader();
    var parts = [], len = 0, r;
    while (!(r = await reader.read()).done){ parts.push(r.value); len += r.value.length; }
    var out = new Uint8Array(len), o = 0;
    parts.forEach(function(pc){ out.set(pc, o); o += pc.length; });
    return asBytes(out);
  }
  // node 兜底：惰性加载 zlib，浏览器打包时不引入
  if (typeof require !== "undefined"){
    var zlib = require("zlib");
    return asBytes(zlib.inflateRawSync(Buffer.from(input)));
  }
  fail("METHOD_UNSUPPORTED", "当前环境无法解压 DEFLATE 条目");
}

function makeEntry(buf, cd, opts, nameInfo){
  var flags = cd.flags, method = cd.method;
  var entry = {
    name: nameInfo.name,
    method: method,
    size: cd.usize,
    utf8: nameInfo.utf8,
    _buf: buf,
    _offset: cd.lho,
    _csize: cd.csize,
    _crc: cd.crc,
    _flags: flags,
    _opts: opts,
    _cached: null
  };

  entry.bytes = async function(){
    if (entry._cached) return entry._cached;
    var view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    var off = entry._offset;
    if (off + 30 > buf.length || view.getUint32(off, true) !== 0x04034b50){
      fail("BAD_ZIP", "本地文件头损坏：" + entry.name);
    }
    var nlen = view.getUint16(off + 26, true);
    var elen = view.getUint16(off + 28, true);
    var start = off + 30 + nlen + elen;
    var end = start + entry._csize;
    if (end > buf.length) fail("BAD_ZIP", "条目数据越界：" + entry.name);
    var compressed = buf.slice(start, end);
    var out;
    if (method === 0){
      out = compressed;
    } else {
      out = await inflateRaw(compressed, entry._opts);
    }
    if (out.length !== entry.size) fail("BAD_ZIP", "解压后大小不符：" + entry.name);
    if (crc32(out) !== entry._crc) fail("BAD_ZIP", "CRC 校验失败：" + entry.name);
    entry._cached = out;
    return out;
  };

  entry.text = async function(){
    return new TextDecoder("utf-8").decode(await entry.bytes());
  };

  return entry;
}

async function unzip(bytes, opts){
  opts = opts || {};
  var buf = toU8(bytes);
  if (buf.length < 22) fail("BAD_ZIP", "文件过短，不是 ZIP");

  var view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // 尾记录 EOCD：在末尾 64KB 内回扫签名
  var eocd = -1;
  var scanStart = Math.max(0, buf.length - 22 - 0xffff);
  for (var p = buf.length - 22; p >= scanStart; p--){
    if (view.getUint32(p, true) === 0x06054b50){ eocd = p; break; }
  }
  if (eocd < 0) fail("BAD_ZIP", "找不到 EOCD 尾记录，不是有效 ZIP");

  var disk = view.getUint16(eocd + 4, true);
  var cdDisk = view.getUint16(eocd + 6, true);
  var count = view.getUint16(eocd + 10, true);
  var cdSize = view.getUint32(eocd + 12, true);
  var cdOffset = view.getUint32(eocd + 16, true);

  if (disk !== 0 || cdDisk !== 0) fail("ZIP64", "分卷 ZIP 不支持");
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff){
    fail("ZIP64", "EOCD 走 ZIP64 标记，本导入仅支持单卷 ZIP32");
  }
  if (cdOffset + cdSize > buf.length) fail("BAD_ZIP", "中央目录越界");

  var entries = [], cursor = cdOffset;
  for (var i = 0; i < count; i++){
    if (cursor + 46 > cdOffset + cdSize) fail("BAD_ZIP", "中央目录记录越界");
    if (view.getUint32(cursor, true) !== 0x02014b50) fail("BAD_ZIP", "中央目录签名错误");

    var flags = view.getUint16(cursor + 8, true);
    var method = view.getUint16(cursor + 10, true);
    var crc = view.getUint32(cursor + 16, true);
    var csize = view.getUint32(cursor + 20, true);
    var usize = view.getUint32(cursor + 24, true);
    var nlen = view.getUint16(cursor + 28, true);
    var elen = view.getUint16(cursor + 30, true);
    var clen = view.getUint16(cursor + 32, true);
    var lho = view.getUint32(cursor + 42, true);

    if (flags & 0x0001) fail("ENCRYPTED", "条目已加密：" + decodeNameSafe(buf, cursor, nlen, flags));
    if (method !== 0 && method !== 8) fail("METHOD_UNSUPPORTED", "不支持的压缩方法 " + method);
    if (csize === 0xffffffff || usize === 0xffffffff) fail("ZIP64", "条目尺寸走 ZIP64 标记");

    var nameRaw = buf.slice(cursor + 46, cursor + 46 + nlen);
    var extra = buf.slice(cursor + 46 + nlen, cursor + 46 + nlen + elen);
    checkExtra(extra);
    var nameInfo = decodeName(nameRaw, flags);

    entries.push(makeEntry(buf, {
      flags: flags, method: method, crc: crc, csize: csize, usize: usize, lho: lho
    }, opts, nameInfo));

    cursor += 46 + nlen + elen + clen;
  }
  if (cursor !== cdOffset + cdSize) fail("BAD_ZIP", "中央目录长度与 EOCD 声明不符");

  return { entries: entries, bad: 0, warnings: [] };
}

function decodeNameSafe(buf, cursor, nlen, flags){
  try { return decodeName(buf.slice(cursor + 46, cursor + 46 + nlen), flags).name; }
  catch (e){ return "(无法解码)"; }
}

/* ══ 来源 C: chat-demo 自有归档 v3（ZIP） ══════════════════════
   条目顺序：manifest.json（必须首位）→ user.json（跳过）→
   chat_sessions/{id}.json → chat_session_index.json →
   chat_sessions/{id}_files/{file_id}_{name}（图片原件，只做映射不进正文）。
   字段与校验对齐 chat-demo-lab/.../history/{format,schema,paths,toLocal}.ts。 */

var MANIFEST_PATH = "manifest.json";
var USER_PATH = "user.json";
var INDEX_PATH = "chat_session_index.json";

function parseSessionPath(path){
  var m = /^chat_sessions\/([^/]+)\.json$/.exec(path);
  return m ? m[1] : null;
}
function sessionFilesDir(id){ return "chat_sessions/" + id + "_files/"; }

function isWebUrl(v){
  if (typeof v !== "string" || !v) return false;
  try { return ["http:", "https:"].includes(new URL(v).protocol); }
  catch (e){ return false; }
}

function readJsonText(text, what){
  try { return JSON.parse(text); }
  catch (e){ fail("ARCHIVE_INCOMPLETE", what + " 不是合法 JSON：" + e.message); }
}

/* v3 片段 → Interchange 气泡 / trace；无法映射的片段计入 dropped */
function handleArchiveFrag(f, cur, dropped){
  if (!f || !f.type){ bump(dropped); return; }
  switch (f.type){
    case "RESPONSE":
    case "TEMPLATE_RESPONSE":
      if (typeof f.content === "string" && f.content.trim()){
        cur.asst.push({ kind: "text", text: f.content.trim(), template: f.type === "TEMPLATE_RESPONSE" });
      }
      break;
    case "THINK":
      if (typeof f.content === "string" && f.content.trim()){
        cur.asst.push({ kind: "reasoning", text: f.content.trim() });
      }
      break;
    case "TOOL_SEARCH": {
      var queries = Array.isArray(f.queries) ? f.queries.filter(Boolean) : [];
      var res = Array.isArray(f.results) ? f.results : [];
      cur.trace.push({
        kind: "search",
        name: "联网检索",
        args: queries.join(", "),
        result: cap(res.map(function(x){
          if (!x) return "";
          return (x.title || "") + (x.url ? "\n" + x.url : "") + (x.snippet ? "\n" + x.snippet : "");
        }).filter(Boolean).join("\n\n")),
        state: f.status === "FAILED" ? "err" : (res.length ? "ok" : "err"),
        ms: 0
      });
      break;
    }
    case "TOOL_OPEN":
      if (!isWebUrl(f.url)){ bump(dropped, "toolOpen"); break; }
      cur.trace.push({
        kind: "tool", name: "打开网页",
        args: f.url || "",
        result: cap((f.title || "") + (f.snippet ? "\n" + f.snippet : "")),
        state: f.status === "FAILED" ? "err" : "ok", ms: 0
      });
      break;
    case "READ_LINK": {
      var links = Array.isArray(f.results) ? f.results : [];
      cur.trace.push({
        kind: "tool", name: "阅读链接",
        args: "",
        result: cap(links.map(function(x){
          if (!x) return "";
          return (x.url || "") + (x.title ? "\n" + x.title : "");
        }).filter(Boolean).join("\n\n")),
        state: "ok", ms: 0
      });
      break;
    }
    case "TOOL_FIND":
      cur.trace.push({
        kind: "note", name: "页内查找",
        args: f.pattern || "", result: "", state: f.status === "FAILED" ? "err" : "ok", ms: 0, hidden: true
      });
      break;
    case "FILE":
      // 图片 / 附件原件只在 ZIP 条目层做匹配映射，不进正文
      bump(dropped, "FILE");
      break;
    case "TIP":
    case "CONTENT_RISK":
    case "PARTIAL_FILE_READ":
    case "TOOL_IMAGE_SEARCH":
      bump(dropped, f.type);
      break;
    default:
      bump(dropped, f.type);
      break;
  }
}

/* 单会话：校验消息树 → 取主线 → 翻成 turns */
function parseArchiveSession(file, sessionId, dropped, warnings){
  if (!isPlainObject(file)) fail("ARCHIVE_INCOMPLETE", "会话文件 " + sessionId + " 不是对象");
  if (typeof file.id !== "string" || file.id !== sessionId){
    fail("ARCHIVE_INCOMPLETE", "会话 id 与条目名不一致：" + sessionId);
  }
  if (!Array.isArray(file.messages)) fail("ARCHIVE_INCOMPLETE", "会话 " + sessionId + " 缺少 messages 数组");

  var byId = {}, messages = file.messages;
  for (var i = 0; i < messages.length; i++){
    var m = messages[i];
    if (!isPlainObject(m) || typeof m.id !== "number" || !isFinite(m.id)){
      fail("ARCHIVE_INCOMPLETE", "会话 " + sessionId + " 存在非法消息节点");
    }
    if (byId[m.id]) fail("ARCHIVE_INCOMPLETE", "会话 " + sessionId + " 消息 id 重复：" + m.id);
    byId[m.id] = m;
  }

  // 父链 / 角色交替校验（对齐 toLocal.buildTree）
  for (var j = 0; j < messages.length; j++){
    var msg = messages[j];
    var parent = msg.parent_id == null ? null : byId[msg.parent_id];
    if (msg.parent_id == null){
      if (msg.role !== "USER") fail("ARCHIVE_INCOMPLETE", "会话 " + sessionId + " 根节点不是 USER");
    } else if (!parent){
      fail("ARCHIVE_INCOMPLETE", "会话 " + sessionId + " 父消息缺失：" + msg.parent_id);
    } else if (parent.role === msg.role){
      fail("ARCHIVE_INCOMPLETE", "会话 " + sessionId + " 角色未交替：" + msg.id);
    }
  }

  if (typeof file.current_message_id !== "number" || !byId[file.current_message_id]){
    fail("ARCHIVE_INCOMPLETE", "会话 " + sessionId + " 的 current_message_id 不在消息树中");
  }

  // 主线：current_message_id 沿 parent_id 严格回溯到根。
  // current 之后的节点与其他子树都是旁支，只计数量，不并进主线
  // （对齐 README：current_message_id 决定当前分支）。
  var mainIds = [], seen = {}, curId = file.current_message_id;
  while (curId != null && byId[curId] && !seen[curId]){
    seen[curId] = 1;
    mainIds.push(curId);
    curId = byId[curId].parent_id;
  }
  mainIds.reverse();

  var branchCount = messages.length - mainIds.length;

  var turns = [], cur = null;
  for (var k = 0; k < mainIds.length; k++){
    var mm = byId[mainIds[k]];
    var frags = Array.isArray(mm.fragments) ? mm.fragments : [];
    if (mm.role === "USER"){
      var utext = frags.filter(function(f){ return f && f.type === "REQUEST"; })
                       .map(function(f){ return typeof f.content === "string" ? f.content : ""; })
                       .filter(Boolean);
      cur = { user: { text: joinText(utext), at: ts(mm.inserted_at) }, asst: [], trace: [], at: ts(mm.inserted_at) };
      turns.push(cur);
      frags.forEach(function(f){
        if (f && f.type !== "REQUEST") handleArchiveFrag(f, cur, dropped);
      });
    } else {
      if (!cur){ cur = { user: null, asst: [], trace: [], at: ts(mm.inserted_at) }; turns.push(cur); }
      var refused = mm.status === "CONTENT_FILTER";
      frags.forEach(function(f){
        if (refused && f && (f.type === "RESPONSE" || f.type === "THINK")){
          bump(dropped, "refusedBody");
          return;
        }
        handleArchiveFrag(f, cur, dropped);
      });
    }
  }

  return {
    id: file.id,
    title: typeof file.title === "string" ? file.title : "",
    createdAt: ts(file.inserted_at),
    updatedAt: ts(file.updated_at),
    meta: {
      pinned: !!file.pinned,
      branches: Math.max(0, branchCount),
      messageCount: messages.length
    },
    turns: normalize(turns, {})
  };
}

async function parseArchive(input, opts){
  opts = opts || {};
  var doc = emptyDoc("chat-demo");
  var entries = Array.isArray(input) ? input : (input && input.entries) || [];
  if (input && input.warnings) doc.warnings = doc.warnings.concat(input.warnings);
  if (!entries.length) fail("BAD_ZIP", "归档内没有任何条目");

  // 1) 首条目必须是 manifest.json
  var first = entries[0];
  if (!first || first.name !== MANIFEST_PATH){
    fail("MANIFEST_NOT_FIRST", "首条目必须是 manifest.json，实际为：" + (first && first.name || "(空)"));
  }

  var manifest = readJsonText(await first.text(), "manifest.json");
  var version = manifest && manifest.export_format_version;
  if (typeof version !== "number" || version !== 3){
    fail("FORMAT_VERSION", "不支持的归档版本：" + version + "（需要 3）");
  }

  var sessionEntries = {}, indexEntry = null, images = {};
  var sessionIdRe = /^chat_sessions\/([^/]+)\.json$/;
  var filesDirRe = /^chat_sessions\/([^/]+)_files\//;

  for (var i = 1; i < entries.length; i++){
    var e = entries[i];
    var name = e.name;
    if (name === USER_PATH) continue;                       // 账号脱敏信息，跳过
    if (name === INDEX_PATH){ indexEntry = e; continue; }
    var sid = parseSessionPath(name);
    if (sid){
      if (sessionEntries[sid]) fail("ARCHIVE_INCOMPLETE", "会话文件重复：" + sid);
      sessionEntries[sid] = e;
      continue;
    }
    var fm = filesDirRe.exec(name);
    if (fm){
      // 图片原件：只记录 条目名 → 会话，不读进正文
      var base = name.slice(fm[0].length);
      var us = base.indexOf("_");
      var fileId = us > 0 ? base.slice(0, us) : base;
      images[name] = { sessionId: fm[1], fileId: fileId };
      continue;
    }
    fail("ARCHIVE_INCOMPLETE", "无法识别的归档条目：" + name);
  }

  if (!indexEntry) fail("ARCHIVE_INCOMPLETE", "缺少 chat_session_index.json");
  var index = readJsonText(await indexEntry.text(), "chat_session_index.json");
  if (!Array.isArray(index)) fail("ARCHIVE_INCOMPLETE", "索引不是数组");

  var listed = {};
  index.forEach(function(en){
    if (!isPlainObject(en) || typeof en.id !== "string"){
      fail("ARCHIVE_INCOMPLETE", "索引项非法");
    }
    if (listed[en.id]) fail("ARCHIVE_INCOMPLETE", "索引会话重复：" + en.id);
    listed[en.id] = en;
  });

  var sessionIds = Object.keys(sessionEntries);
  var listedIds = Object.keys(listed);
  // 索引与会话文件必须一一对应
  if (listedIds.length !== sessionIds.length ||
      sessionIds.some(function(id){ return !listed[id]; }) ||
      listedIds.some(function(id){ return !sessionEntries[id]; })){
    fail("ARCHIVE_INCOMPLETE", "索引与会话文件未一一对应");
  }

  for (var s = 0; s < sessionIds.length; s++){
    var sid2 = sessionIds[s];
    var json = readJsonText(await sessionEntries[sid2].text(), "会话 " + sid2);
    doc.sessions.push(parseArchiveSession(json, sid2, doc.dropped, doc.warnings));
  }

  doc.meta = { images: images };
  return doc;
}

/* ══ 公共层：归一化（过滤 / 去重 / 分气泡 / 排序） ═══════════ */

function normalize(turns, meta){
  var out = [];
  for (var i = 0; i < turns.length; i++){
    var t = turns[i];
    if (!t) continue;
    // 无用户输入且无正文，只有工具——多为内部注入，整条丢
    var hasUser = !!(t.user && String(t.user.text || "").trim());
    var asstText = [], asstReason = [], trace = t.trace || [];
    for (var k = 0; k < (t.asst || []).length; k++){
      var a = t.asst[k];
      if (a.kind === "text") asstText.push(a.text);
      else if (a.kind === "reasoning") asstReason.push(a.text);
    }
    var body = joinText(asstText);
    var reason = joinText(asstReason);
    if (!hasUser && !body && !reason && !trace.length) continue;
    if (!hasUser && !body && !reason) continue;      // 只有工具、没人说话 → 不是对话

    // 工具行去重：同 id 只留一条（有的源两条都写了）
    var seen = {}, dedup = [];
    for (var m = 0; m < trace.length; m++){
      var tr = trace[m];
      if (tr.id && tr.kind === "tool"){
        if (seen[tr.id]) continue;
        seen[tr.id] = 1;
      }
      dedup.push(tr);
    }

    out.push({
      user: hasUser ? { text: String(t.user.text).trim(), at: t.user.at || 0 } : null,
      asst: { text: body, reasoning: reason },
      trace: dedup,
      at: t.at || (t.user && t.user.at) || 0,
      endReason: t.endReason || ""
    });
  }
  return out;
}

/* 统计：给导入清单显示 "N 个会话 / M 轮 / K 次调用" */
function stats(doc){
  var s = { sessions: doc.sessions.length, turns: 0, tools: 0, bad: doc.bad || 0 };
  doc.sessions.forEach(function(x){
    s.turns += x.turns.length;
    x.turns.forEach(function(t){ s.tools += t.trace.filter(function(r){ return r.kind === "tool" || r.kind === "search"; }).length; });
  });
  return s;
}

/* ══ 落进 T2 的 node 树 ══════════════════════════════════════ */
/* addNode(role, content, parentId) 由调用方注入，避免核心层依赖 UI */

function toSession(api, item, opts){
  opts = opts || {};
  var s = api.newSession();
  s.title = item.title || api.titleOf(item) || "导入的对话";
  s.from = item.from || "import";
  s.at = item.createdAt || (item.turns[0] && item.turns[0].at) || Date.now();
  if (item.meta && item.meta.cwd) s.importMeta = item.meta;

  var parentId = null;
  item.turns.forEach(function(t){
    var u = null;
    if (t.user && t.user.text){
      u = api.addNode("user", t.user.text, parentId);
      parentId = u.id;
    }
    if (t.asst && (t.asst.text || t.asst.reasoning)){
      var a = api.addNode("assistant", t.asst.text || "", parentId);
      if (t.asst.reasoning) a.reasoning = t.asst.reasoning;
      parentId = a.id;
    }
    // trace 挂在「这一轮最后一个助手节点」上；没有助手节点就挂在用户节点
    var host = s.nodes[parentId];
    if (host && t.trace && t.trace.length){
      host.trace = host.trace || [];
      t.trace.forEach(function(r, i){
        host.trace.push({
          id: (r.id || ("imp" + i + "_" + Math.random().toString(36).slice(2, 7))),
          name: r.name || r.kind || "tool",
          args: r.args || "",
          result: r.result || "",
          state: r.state || "ok",
          ms: r.ms || 0,
          hidden: !!r.hidden,
          kind: r.kind || "tool"
        });
      });
    }
  });
  return s;
}

/* ══ 入口 ═══════════════════════════════════════════════════ */

function looksLikeZip(bytes){
  return bytes.length >= 4 &&
    bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;
}

/* ZIP 分派：先解包看条目名，再决定谁来读。
   不能像以前那样「ZIP 一律当 chat-demo v3」——dsh 包与手机端包都会在
   MANIFEST_NOT_FIRST 上直接失败，而那正是用户手里真正拿着的东西。 */
async function adaptZip(raw, opts){
  var archive = await unzip(raw, opts);
  var names = archive.entries.map(function(e){ return e.name; });
  var first = names[0] || "";

  // chat-demo 自有归档 v3：manifest.json 必须首位（官方格式本身就这么规定）
  if (first === MANIFEST_PATH) return parseArchive(archive, opts);

  var plan = zipPlan(names);

  // dsh：一包一会话；subagents/<id>/session.v4.jsonl 也算独立会话，一并收
  if (plan.kind === "dsh"){
    var dd = emptyDoc("dsh");
    dd.archive = { files: archive.entries.length, names: names.slice(0, 40) };
    for (var i = 0; i < archive.entries.length; i++){
      var e = archive.entries[i];
      if (!/session\.v\d+\.jsonl$/.test(e.name)){
        if (/session\.v\d+\.jsonl\.zstd$/.test(e.name))
          dd.warnings.push(e.name + "：还是 zstd 压缩态，需先解压（本轮不支持 zstd）");
        continue;
      }
      try {
        var sub = parseDsh(await e.text(), { path: e.name });
        sub.sessions.forEach(function(x){ dd.sessions.push(x); });
        dd.bad += sub.bad;
        if (sub.badLines && sub.badLines.length) dd.badLines = dd.badLines.concat(sub.badLines);
        if (sub.warnings && sub.warnings.length) dd.warnings = dd.warnings.concat(sub.warnings);
      } catch (err){
        dd.bad++;
        dd.warnings.push(e.name + "：" + ((err && err.message) || err));
      }
    }
    if (!dd.sessions.length) fail("BAD_ZIP", "ZIP 里没找到可读的 session.v4.jsonl");
    return dd;
  }

  // DeepSeek 手机端：单个 conversations.json（旧版叫 converts.json），顶层数组
  if (plan.kind === "deepseek"){
    for (var j = 0; j < archive.entries.length; j++){
      var ce = archive.entries[j];
      if (!/(^|\/)(conversations|converts)\.json$/.test(ce.name)) continue;
      var text;
      try { text = await ce.text(); }
      catch (err){ fail("BAD_ZIP", "读不出 " + ce.name + "：" + ((err && err.message) || err)); }
      var obj;
      try { obj = JSON.parse(text); }
      catch (err){ fail("BAD_JSON", ce.name + " 不是合法 JSON：" + ((err && err.message) || err)); }
      var doc = parseConversations(obj, { path: ce.name });
      doc.archive = { files: archive.entries.length, names: names.slice(0, 40) };
      return doc;
    }
    fail("ARCHIVE_INCOMPLETE", "这个 ZIP 像手机端导出，但里面没有 conversations.json");
  }

  // 认不出：把条目名带回去，让人知道该找什么
  var unk = emptyDoc("?");
  unk.warnings.push("认不出这个 ZIP：没有 manifest.json、没有 conversations.json、也没有 session.v4.jsonl");
  unk.archive = { files: archive.entries.length, names: names.slice(0, 40) };
  return unk;
}

function adapt(input, opts){
  opts = opts || {};
  var fmt = opts.format;

  if (input != null && typeof input !== "string"){
    // 二进制入口：ArrayBuffer / Uint8Array / Buffer
    if (typeof ArrayBuffer !== "undefined" && input instanceof ArrayBuffer) input = new Uint8Array(input);
    if (input instanceof Uint8Array || (typeof Buffer !== "undefined" && Buffer.isBuffer(input))){
      var raw = toU8(input);
      // ZIP 头在，就一定是压缩包，先解包再判断来源
      if (looksLikeZip(raw)) return adaptZip(raw, opts);
      if (!fmt) fmt = "deepseek";
      input = new TextDecoder().decode(raw);
    }
    // 已经解析好的对象/数组：Skill、连接器可以直接把 JSON 丢进来
    if (typeof input !== "string" && (Array.isArray(input) || isPlainObject(input))){
      return parseConversations(input, opts.hint);
    }
  }

  if (!fmt) fmt = detect(input);
  if (fmt === "dsh") return parseDsh(input, opts.hint);
  if (fmt === "deepseek"){
    var obj;
    try { obj = JSON.parse(input); }
    catch (e){
      var bad = emptyDoc("deepseek");
      bad.warnings.push("JSON 解析失败：" + e.message);
      return bad;
    }
    return parseConversations(obj, opts.hint);
  }
  if (fmt === "archive"){
    // 文本形式走 archive 没有意义，交给调用方传 bytes
    var no = emptyDoc("chat-demo");
    no.warnings.push("archive 需要二进制 ZIP 输入，请传 ArrayBuffer / Uint8Array");
    return no;
  }
  var unknown = emptyDoc("?");
  unknown.warnings.push("认不出格式（既不像 dsh 事件流，也不像 conversations.json 或归档 ZIP）");
  return unknown;
}

function detect(text){
  var head = String(text).slice(0, 4096);
  if (/^\s*\[\s*\{/.test(head) || /"mapping"\s*:/.test(head)) return "deepseek";
  if (/"type"\s*:\s*"session"/.test(head)) return "dsh";
  if (/"type"\s*:\s*"turn\/start"/.test(head)) return "dsh";
  // 逐行试探
  var lines = String(text).split(/\r?\n/).slice(0, 5);
  for (var i = 0; i < lines.length; i++){
    if (!lines[i].trim()) continue;
    try {
      var e = JSON.parse(lines[i]);
      if (e && typeof e.type === "string" && e.type.indexOf("/") > 0) return "dsh";
      if (e && Array.isArray(e)) return "deepseek";
      break;
    } catch (err){ }
  }
  return "?";
}

/* ZIP 条目名判断（旧版计划器，保留兼容）：一个包里有几份会话 */
function zipPlan(names){
  var plan = { kind: "?", sessionFiles: [], conversations: [], media: [], other: [] };
  names.forEach(function(n){
    if (/session\.v\d+\.jsonl$/.test(n)) plan.sessionFiles.push(n);
    else if (/conversations\.json$/.test(n)) plan.conversations.push(n);
    else if (/(^|\/)media\/|\.(png|jpg|jpeg|webp|gif|heic)$/i.test(n)) plan.media.push(n);
    else plan.other.push(n);
  });
  if (plan.sessionFiles.length) plan.kind = "dsh";
  else if (plan.conversations.length) plan.kind = "deepseek";
  plan.split = plan.kind === "dsh" ? "file" : "array";   // dsh 按文件分组，DeepSeek 按数组项分组
  return plan;
}

var T2Import = {
  adapt: adapt, detect: detect, stats: stats, toSession: toSession,
  parseDsh: parseDsh, parseConversations: parseConversations,
  parseArchive: parseArchive, unzip: unzip, zipPlan: zipPlan,
  cap: cap, RESULT_CAP: RESULT_CAP, ImportError: ImportError
};

global.T2Import = T2Import;
if (typeof module !== "undefined" && module.exports) module.exports = T2Import;

})(typeof globalThis !== "undefined" ? globalThis : this);
