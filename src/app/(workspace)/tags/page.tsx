import { TagManager } from "@/app/_components/tag-manager";
import { mutationNoticeMessage } from "@/app/_lib/mutation-result";
import { listTagsWithUsage } from "@/modules/tags/service";

export default async function TagsPage({ searchParams }: { searchParams: Promise<{ error?: string; success?: string }> }) {
  const query = await searchParams;
  return <section className="workspace-view resource-page">
    {query.error && <div className="integrity-notice">{mutationNoticeMessage(query.error)}</div>}
    {query.success && <div className="success-notice">标签已更新。</div>}
    <TagManager tags={listTagsWithUsage()} />
  </section>;
}
