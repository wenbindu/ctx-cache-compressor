declare module "*.html" {
  const bundle: import("bun").HTMLBundle;
  export default bundle;
}
declare module "*.jsonl" { const text: string; export default text; }
