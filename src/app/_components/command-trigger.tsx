"use client";

import { Search } from "lucide-react";
import { Shortcut } from "@/app/_components/ui/shortcut";

export function CommandTrigger() {
  return <button className="command-trigger" type="button" aria-label="打开命令面板" onClick={() => window.dispatchEvent(new Event("eremite:open-command"))}><Search size={17} /><span>搜索或输入命令</span><Shortcut keys={["mod", "K"]} /></button>;
}
