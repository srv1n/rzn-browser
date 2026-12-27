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
  /** The readers of an open page, by workflow id: the manifest as it runs in place, and its scripts by step. */
  export const saveReaders: Readonly<Record<string, { manifest: any; scripts: Readonly<Record<string, PackagedScript>> }>>;
}
