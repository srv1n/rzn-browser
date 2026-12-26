declare module 'virtual:rzn-packaged-scripts' {
  export type PackagedScript = (args: unknown[], params: Record<string, unknown>, wantsReturn: boolean, errorKey: string) => Promise<unknown>;
  /** One step a script was packed for. */
  export interface PackagedUse {
    workflow: string;
    step: string;
    /** The step's arguments: a fixed text, or null where the workflow puts a parameter. */
    args: (string | null)[];
    /** The names of the workflow's parameters. */
    params: string[];
  }
  /** By the sha256 of the workflow script's text. Built by `packagedScriptsBuild.ts`. */
  export const packagedScripts: Readonly<Record<string, { origin: string; uses: PackagedUse[]; run: PackagedScript }>>;
}
