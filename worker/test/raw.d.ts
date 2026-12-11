// Vite's ?raw imports (a file's text), used in tests.
declare module '*?raw' {
  const text: string;
  export default text;
}
