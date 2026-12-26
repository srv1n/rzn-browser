declare module 'virtual:rzn-packaged-scripts' {
  /** By the sha256 of the workflow script's text. Built by `packagedScriptsBuild.ts`. */
  export const packagedScripts: Readonly<Record<string,
    (args: unknown[], params: Record<string, unknown>, wantsReturn: boolean, errorKey: string) => Promise<unknown>>>;
}
