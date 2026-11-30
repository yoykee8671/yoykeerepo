// 테스트용: server.js 의 최상위 function 선언만 떼어 내 격리된 vm 에서 불러온다(서버를 띄우지 않는다).
//   const fns = loadServerFunctions(["priceDraft", "computeSettlementResult"]);
// 최상위 const/let 은 가져오지 않으므로, 순수 계산 함수(가격·정산) 검증에만 쓴다.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

function topLevelFunctions(src) {
  const out = [];
  const re = /^(async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/gm;
  let m;
  while ((m = re.exec(src))) {
    // 여는 중괄호부터 짝이 맞는 닫는 중괄호까지(문자열·정규식·주석을 대략 건너뛴다).
    let i = src.indexOf("{", m.index + m[0].length - 1);
    // 매개변수 기본값 안의 { } 를 건너뛰려고 ')' 다음의 첫 '{' 를 찾는다.
    let depthP = 1;
    let j = m.index + m[0].length;
    while (j < src.length && depthP > 0) {
      const c = src[j];
      if (c === "(") depthP++;
      else if (c === ")") depthP--;
      else if (c === '"' || c === "'" || c === "`") j = skipString(src, j);
      j++;
    }
    i = src.indexOf("{", j);
    let depth = 0;
    let k = i;
    for (; k < src.length; k++) {
      const c = src[k];
      if (c === '"' || c === "'" || c === "`") { k = skipString(src, k); continue; }
      if (c === "/" && src[k + 1] === "/") { k = src.indexOf("\n", k); continue; }
      if (c === "/" && src[k + 1] === "*") { k = src.indexOf("*/", k) + 1; continue; }
      if (c === "/" && /[(,=:[!&|?{};\n]\s*$/.test(src.slice(Math.max(0, k - 20), k))) { k = skipRegex(src, k); continue; }
      if (c === "{") depth++;
      else if (c === "}") { depth--; if (depth === 0) break; }
    }
    out.push({ name: m[2], code: src.slice(m.index, k + 1) });
    re.lastIndex = k + 1;
  }
  return out;
}

function skipString(src, i) {
  const q = src[i];
  for (let k = i + 1; k < src.length; k++) {
    if (src[k] === "\\") { k++; continue; }
    if (q === "`" && src[k] === "$" && src[k + 1] === "{") {
      let depth = 1; k += 2;
      for (; k < src.length && depth; k++) {
        if (src[k] === '"' || src[k] === "'" || src[k] === "`") { k = skipString(src, k); continue; }
        if (src[k] === "{") depth++;
        else if (src[k] === "}") depth--;
      }
      k--; continue;
    }
    if (src[k] === q) return k;
  }
  return src.length;
}

function skipRegex(src, i) {
  let inClass = false;
  for (let k = i + 1; k < src.length; k++) {
    if (src[k] === "\\") { k++; continue; }
    if (src[k] === "[") inClass = true;
    else if (src[k] === "]") inClass = false;
    else if (src[k] === "/" && !inClass) return k;
    else if (src[k] === "\n") return i; // 정규식이 아니었다
  }
  return i;
}

// 최상위 상수 중 리터럴로 시작하는 것(new Set([...]), [..], {..}, 숫자, 문자열)만. 하나씩 실행해 보고 실패하면 뺀다.
function topLevelConsts(src) {
  const out = [];
  const re = /^const\s+([A-Za-z0-9_$]+)\s*=\s*/gm;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[0].length;
    if (!/^(new (Set|Map)\(|\[|\{|"|'|`|-?\d|Object\.freeze\()/.test(src.slice(start, start + 20))) continue;
    let depth = 0;
    let k = start;
    for (; k < src.length; k++) {
      const c = src[k];
      if (c === '"' || c === "'" || c === "`") { k = skipString(src, k); continue; }
      if (c === "/" && src[k + 1] === "/") { k = src.indexOf("\n", k); continue; }
      if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) depth--;
      else if (c === ";" && depth === 0) break;
    }
    out.push({ name: m[1], code: src.slice(m.index, k + 1) });
    re.lastIndex = k + 1;
  }
  return out;
}

export function loadServerFunctions(names, { file = process.env.SERVER_JS || path.join(here, "..", "..", "server.js"), globals = {} } = {}) {
  const src = fs.readFileSync(file, "utf8");
  const fns = topLevelFunctions(src);
  const context = vm.createContext({ console, crypto, Date, Math, JSON, Number, String, Array, Object, Map, Set, RegExp, Intl, Error, ...globals });
  // 함수 선언을 먼저 올리고(호이스팅), 상수는 var 로 바꿔 하나씩 — 런타임에 기대는 상수는 실패해서 빠진다.
  vm.runInContext(fns.map((f) => f.code).join("\n\n"), context, { filename: "server-fns.js" });
  for (const c of topLevelConsts(src)) {
    try { vm.runInContext(c.code.replace(/^const\s+/, "var "), context); } catch { /* 건너뜀 */ }
  }
  vm.runInContext(`globalThis.__fns = { ${names.join(", ")} };`, context);
  return context.__fns;
}
