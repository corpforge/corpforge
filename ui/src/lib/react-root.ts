import { createRoot, type Root } from "react-dom/client";

export interface CorpForgeReactRootHost {
  __corpforgeReactRoot?: Root;
}

type CreateRoot = (container: Parameters<typeof createRoot>[0]) => Root;

/**
 * Keep one React root per browser window even if Vite evaluates the entry
 * module more than once during a development reload.
 */
export function getOrCreateCorpForgeReactRoot(
  host: object,
  container: Parameters<typeof createRoot>[0],
  create: CreateRoot = createRoot,
): Root {
  const rootHost = host as CorpForgeReactRootHost;
  if (rootHost.__corpforgeReactRoot) return rootHost.__corpforgeReactRoot;

  const root = create(container);
  rootHost.__corpforgeReactRoot = root;
  return root;
}
