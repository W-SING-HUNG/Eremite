import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { isMarkdownTooComplex } from "@/modules/viewer/markdown-complexity";

const plugins = [remarkGfm];
const safeExternalUrl = (href?: string) => href && /^(https?:\/\/|mailto:)/iu.test(href) ? href : undefined;

export function ViewerMarkdownContent({ source }: { source: string }) {
  if (isMarkdownTooComplex(source)) return <p>此 Markdown 的字符或行数超过排版上限，可下载原件后查看。</p>;
  return <Markdown remarkPlugins={plugins} skipHtml components={{
    a: ({ href, children }) => <a href={safeExternalUrl(href)} target="_blank" rel="noopener noreferrer">{children}</a>,
    img: ({ alt }) => <span className="markdown-external-image">外部图片未加载{alt ? `：${alt}` : ""}</span>,
  }}>{source}</Markdown>;
}
