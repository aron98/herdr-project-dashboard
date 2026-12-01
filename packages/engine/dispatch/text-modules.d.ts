/** Bun imports `with { type: "text" }` as the file's text, embedded in a compiled binary. */
declare module "*.md" {
  const text: string;
  export default text;
}
