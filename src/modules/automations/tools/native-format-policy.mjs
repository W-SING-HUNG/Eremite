function fileName(value) { return value.split(/[\\/]/u).at(-1); }
function extensionOf(value) {
  const base=fileName(value), index=base.lastIndexOf('.');
  return index>0&&base!=='..'?base.slice(index):'';
}
export function nativeConvertedName(originalName, extension) {
  const base=fileName(originalName), suffix=extensionOf(base);
  return base.slice(0,base.length-suffix.length) + extension;
}
export function inferNativeConversionSource(filename, mimeType) {
  const ext = extensionOf(filename).toLowerCase(); const mime = mimeType.toLowerCase().split(";", 1)[0];
  if (ext === ".png" || mime === "image/png") return "png"; if ([".jpg", ".jpeg"].includes(ext) || mime === "image/jpeg") return "jpeg"; if (ext === ".webp" || mime === "image/webp") return "webp"; if (ext === ".avif" || mime === "image/avif") return "avif";
  if ([".md", ".markdown"].includes(ext) || ["text/markdown", "text/x-markdown"].includes(mime)) return "markdown"; if ([".html", ".htm"].includes(ext) || mime === "text/html") return "html";
  if (ext === ".docx" || mime.includes("wordprocessingml.document")) return "docx"; if (ext === ".xlsx" || mime.includes("spreadsheetml.sheet")) return "xlsx"; if (ext === ".pptx" || mime.includes("presentationml.presentation")) return "pptx"; return null;
}
export function parseNativePdfPages(value) {
  const tokens = value.normalize("NFKC").trim().split(/[，,]/u).map((token) => token.trim()).filter(Boolean);
  if (tokens.length < 1 || tokens.length > 10_000) throw new Error("input_unavailable");
  const pages = [];
  for (const token of tokens) {
    const range = token.match(/^(\d+)\s*[-–—]\s*(\d+)$/u);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end - start > 10_000) throw new Error("input_unavailable");
      for (let page = start; page <= end; page += 1) pages.push(page - 1);
    } else {
      const page = Number(token);
      if (!/^\d+$/u.test(token) || !Number.isSafeInteger(page) || page < 1) throw new Error("input_unavailable");
      pages.push(page - 1);
    }
    if (pages.length > 20_000) throw new Error("input_unavailable");
  }
  return { mode: "pages", pages };
}

export function parseNativePdfParameters(operation, value) {
  if (operation === "pdf.merge") return undefined;
  if (operation === "pdf.split") {
    const n = Number(value.splitEvery);
    if (!Number.isSafeInteger(n) || n < 1 || n > 10_000) throw new Error("input_unavailable");
    return { strategy: { type: "every", n } };
  }
  if (operation === "pdf.extract") return { pageSelector: parseNativePdfPages(String(value.pageSelector ?? "")) };
  if (operation === "pdf.rotate") {
    const angle = Number(value.rotateAngle);
    const mode = String(value.rotateMode);
    if (![90, 180, 270].includes(angle) || !["relative", "absolute"].includes(mode)) throw new Error("input_unavailable");
    return { pages: parseNativePdfPages(String(value.pageSelector ?? "")), angle, mode };
  }
  return { pageOrder: parseNativePdfPages(String(value.pageOrder ?? "")).pages };
}

export function isNativePdf(filename, mimeType) {
  return extensionOf(filename).toLowerCase() === ".pdf" || mimeType.toLowerCase().split(";", 1)[0] === "application/pdf";
}
