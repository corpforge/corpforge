// Audited non-product inputs, shared by routing, Vitest selection and task hashing.
// Do not broaden this to all Markdown: docs/api and bundled skills are runtime inputs.
export function documentationInput(file) {
  if (file === "doc/DEVELOPING.md" || file === "doc/DATABASE.md") return "guidance";
  if (file.split("/").includes("..")) return null;
  if (/^doc\/plans\/(?:[^/]+\/)*[^/]+\.md$/.test(file)) return "historical";
  // Local lab material: no product code, build or test reads it.
  if (file.startsWith("experiments/")) return "experiment";
  return null;
}

export const productInputs = (files) => files.filter((file) => !documentationInput(file));
