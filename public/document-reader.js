const maxFileBytes = 10 * 1024 * 1024;
const maxTextLength = 200000;
const wordNamespace = new Set([
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "http://purl.oclc.org/ooxml/wordprocessingml/main"
]);

class DocumentError extends Error {}

function checkLength(length) {
  if (length > maxTextLength) throw new DocumentError("文档正文超过 20 万字，请按需求拆分后导入。");
}

function decodeText(bytes) {
  let encoding = "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
  return new TextDecoder(encoding, {fatal:true}).decode(bytes);
}

function parseXml(bytes) {
  const xml = decodeText(bytes);
  if (/<!DOCTYPE/i.test(xml)) throw new DocumentError("Word 文件包含不支持的 XML 声明，请重新另存为 .docx。");
  let tags = 0;
  for (let pos = xml.indexOf("<"); pos !== -1; pos = xml.indexOf("<",pos+1)) {
    if (++tags > 250000) throw new DocumentError("Word 文档结构过于复杂，请按需求拆分后导入。");
  }
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagNameNS("*","parsererror").length) throw new Error("Invalid XML");
  return doc;
}

// Only inflate the requested package part. Bound actual output as well as the
// advertised size, including ZIPs whose local headers use data descriptors.
function wordPart(archive, name, limit, zip) {
  let length = 0, complete = false, entries = 0;
  const chunks = [];
  const reader = new zip.Unzip(entry => {
    if (++entries > 4096) throw new DocumentError("Word 文件包含过多条目，请另存或拆分后导入。");
    if (entry.name !== name) return;
    const tooLarge = () => new DocumentError("Word 文件解压后的正文过大，请按需求拆分后导入。");
    if (entry.originalSize > limit) throw tooLarge();
    entry.ondata = (error, chunk, last) => {
      if (error) throw error;
      length += chunk.length;
      if (length > limit) throw tooLarge();
      if (chunk.length) chunks.push(chunk);
      complete = last;
    };
    entry.start();
  });
  reader.register(zip.UnzipInflate);
  for (let start = 0; start < archive.length && !complete; start += 4096) {
    const end = Math.min(start + 4096, archive.length);
    reader.push(archive.subarray(start,end), end === archive.length);
  }
  if (!complete) return null;
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {bytes.set(chunk,offset);offset += chunk.length;}
  return bytes;
}

async function wordText(bytes) {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error("Invalid ZIP");
  // A truncated download can contain a readable main part but no ZIP directory.
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const earliest = Math.max(0,bytes.length-65557);
  let directoryFound = false;
  for (let pos = bytes.length-22; pos >= earliest; pos--) {
    if (view.getUint32(pos,true) !== 0x06054b50 || pos+22+view.getUint16(pos+20,true) !== bytes.length) continue;
    const start = view.getUint32(pos+16,true);
    const size = view.getUint32(pos+12,true);
    if (size >= 46 && start+size <= pos && view.getUint32(start,true) === 0x02014b50) directoryFound = true;
    break;
  }
  if (!directoryFound) throw new Error("Missing ZIP directory");
  const zip = await import("./vendor/fflate/browser.js");
  let partName = "word/document.xml";
  const links = wordPart(bytes,"_rels/.rels",256 * 1024,zip);
  if (links) {
    const main = [...parseXml(links).getElementsByTagNameNS("*","Relationship")].find(
      link => link.getAttribute("Type")?.endsWith("/officeDocument") && link.getAttribute("TargetMode") !== "External");
    if (!main) throw new Error("Missing document relationship");
    const target = main.getAttribute("Target") || "";
    partName = decodeURIComponent(target.replace(/^\//,""));
    if (!partName || /^(?:[a-z]+:|\/)/i.test(partName) || partName.split("/").includes("..")) throw new Error("Invalid part name");
  }
  const part = wordPart(bytes,partName,8 * 1024 * 1024,zip);
  if (!part) throw new Error("Missing Word body");
  const root = parseXml(part).documentElement;
  if (root.localName !== "document" || !wordNamespace.has(root.namespaceURI)) throw new Error("Invalid Word body");
  const body = root.getElementsByTagNameNS(root.namespaceURI,"body")[0];
  if (!body) throw new Error("Missing Word body");
  const text = [];
  let length = 0;
  function add(str) {
    checkLength(length += str.length);
    text.push(str);
  }
  function walk(element,depth) {
    if (depth > 128) throw new DocumentError("Word 文件的嵌套层级过深，请重新另存为 .docx。");
    const name = element.namespaceURI === root.namespaceURI ? element.localName : "";
    if (name === "del" || name === "moveFrom") return;
    if (name === "t") {add(element.textContent);return;}
    if (name === "tab") {add("\t");return;}
    if (name === "br" || name === "cr") {add("\n");return;}
    if (name === "noBreakHyphen") {add("‑");return;}
    for (let child = element.firstElementChild; child; child = child.nextElementSibling) walk(child,depth+1);
    if (name === "p") add("\n");
    if (name === "tc" || name === "tr") {
      if (text.at(-1) === (name === "tc" ? "\n" : "\t")) {text.pop();length--;}
      add(name === "tc" ? "\t" : "\n");
    }
  }
  walk(body,0);
  return text.join("");
}

async function pdfText(bytes,onWarning) {
  const pdf = await import("./vendor/pdfjs/pdf.min.mjs");
  pdf.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs",import.meta.url).href;
  const task = pdf.getDocument({data:bytes, cMapUrl:new URL("./vendor/pdfjs/cmaps/",import.meta.url).href,
    cMapPacked:true, useWorkerFetch:true, useWasm:false, isEvalSupported:false, enableXfa:false, disableFontFace:true});
  let timer;
  async function extract() {
    const doc = await task.promise;
    if (doc.numPages > 200) throw new DocumentError("PDF 超过 200 页，请按需求拆分后导入。");
    const text = [], emptyPages = [];
    let length = 0;
    function add(str) {checkLength(length += str.length);text.push(str);}
    for (let index = 1; index <= doc.numPages; index++) {
      const page = await doc.getPage(index);
      const stream = page.streamTextContent().getReader();
      let previous = null, hasText = false;
      try {
        while (true) {
          const {value,done} = await stream.read();
          if (done) break;
          for (const item of value.items) {
            if (typeof item.str !== "string") continue;
            if (!hasText && item.str.trim()) hasText = true;
            if (previous && item.str && item.dir === "ltr" && previous.dir === "ltr") {
              const height = Math.max(1,Math.abs(item.height),Math.abs(previous.height));
              const gap = item.transform[4] - previous.transform[4] - previous.width;
              if (Math.abs(item.transform[5] - previous.transform[5]) > height * 0.8) add("\n");
              else if (!/\s$/.test(previous.str) && !/^\s/.test(item.str) && gap > height * 0.3) add(gap > height ? "\t" : " ");
            }
            if (item.str) {add(item.str);previous = item;}
            if (item.hasEOL) {add("\n");previous = null;}
          }
        }
      } finally {
        stream.releaseLock();
        page.cleanup();
      }
      if (!hasText) emptyPages.push(index);
      add("\n");
    }
    const result = text.join("").trim();
    if (!result) throw new DocumentError("PDF 没有可提取的文字。扫描件请先做 OCR 文字识别，再导入。");
    if (emptyPages.length) {
      const numbers = emptyPages.slice(0,12).join("、");
      const remaining = emptyPages.length > 12 ? " 等 " + emptyPages.length : "";
      onWarning?.("第 " + numbers + remaining + " 页未提取到文字，请对照原件。");
    }
    return result;
  }
  try {
    const timeout = new Promise((_,reject) => {
      timer = setTimeout(() => reject(new DocumentError("PDF 解析超时，请按需求拆分后导入。")),45000);
    });
    return await Promise.race([extract(),timeout]);
  } catch (error) {
    if (error.name === "PasswordException") throw new DocumentError("PDF 已加密，请先解除密码保护，再导入。");
    throw error;
  } finally {
    clearTimeout(timer);
    await task.destroy();
  }
}

export async function readRequirementFile(file,onWarning) {
  const ext = file.name.split(".").at(-1).toLowerCase();
  if (ext === "doc") throw new DocumentError("旧版 Word 文件请先另存为 .docx，再导入。");
  if (!["docx","pdf","md"].includes(ext)) throw new DocumentError("请选择 Word（.docx）、PDF 或 Markdown（.md）文件。");
  if (file.size > maxFileBytes) throw new DocumentError("单个文件不能超过 10 MB，请拆分后导入。");
  if (!file.size) throw new DocumentError("文件为空，请选择包含需求正文的文档。");
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text;
    if (ext === "docx") text = await wordText(bytes);
    else if (ext === "pdf") text = await pdfText(bytes,onWarning);
    else text = decodeText(bytes);
    checkLength(text.length);
    if (text.includes("\0")) throw new Error("Invalid text");
    text = text.replace(/\r\n?/g,"\n").trim();
    if (!text) throw new DocumentError("文件没有可提取的文字，请选择含正文的文档。");
    return text;
  } catch (error) {
    if (error instanceof DocumentError) throw error;
    const format = {docx:"Word",pdf:"PDF",md:"Markdown"}[ext];
    throw new DocumentError("无法读取 " + format + " 文件，请确认格式正确且文件完好后重试。");
  }
}
