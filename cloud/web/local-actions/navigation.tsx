import { createContext, useContext, type AnchorHTMLAttributes } from "react";

export const NavigationContext = createContext<{ replace(path: string): void; refresh(): void; push(path: string): void; navigate(path: string): void } | null>(null);

export function useRouter() {
  const navigation = useContext(NavigationContext);
  if (!navigation) throw new Error("workspace navigation is unavailable");
  return navigation;
}

export default function WorkspaceLink({ href, onClick, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const navigation = useRouter();
  return <a {...props} href={href} onClick={(event) => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    navigation.navigate(href);
  }} />;
}

export const usePathname = () => "/workspace";
const workspaceParams = new URLSearchParams();
export const useSearchParams = () => workspaceParams;
