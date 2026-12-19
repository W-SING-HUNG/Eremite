import { AskEremite } from "@/app/_components/ask-eremite";
import { NavigationContext } from "./navigation";
import type { AIContextTarget } from "@/modules/ai/chat-contracts";
export { ViewerMarkdownContent } from "@/app/_components/file-viewer/renderers/viewer-markdown-content";

export function WorkspaceAsk({ request, target, close, openPath, historyRevision, retainIntent, releaseIntent }: {
  request: typeof fetch; target?: { target: AIContextTarget; label: string }; close(): void; openPath(path: string): void;
  historyRevision?:string;
  retainIntent?(intent:{key:string;requestId:string;revision:number}):Promise<{key:string;requestId:string;revision:number}>;
  releaseIntent?(requestId:string):Promise<void>;
}) {
  const navigation = { replace: openPath, push: openPath, navigate: openPath, refresh() {} };
  return <NavigationContext.Provider value={navigation}>
    <AskEremite workspace={{ request, target, close, historyRevision, retainIntent, releaseIntent }} />
  </NavigationContext.Provider>;
}
