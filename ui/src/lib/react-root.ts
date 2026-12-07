import { createRoot, type Root } from "react-dom/client";

export interface CrewforgeReactRootHost {
  __crewforgeReactRoot?: Root;
}

type CreateRoot = (container: Parameters<typeof createRoot>[0]) => Root;

/**
 * Keep one React root per browser window even if Vite evaluates the entry
 * module more than once during a development reload.
 */
export function getOrCreateCrewforgeReactRoot(
  host: object,
  container: Parameters<typeof createRoot>[0],
  create: CreateRoot = createRoot,
): Root {
  const rootHost = host as CrewforgeReactRootHost;
  if (rootHost.__crewforgeReactRoot) return rootHost.__crewforgeReactRoot;

  const root = create(container);
  rootHost.__crewforgeReactRoot = root;
  return root;
}
