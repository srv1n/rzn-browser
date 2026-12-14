declare module 'virtual:rzn-work-tab-policies' {
  export const workTabPolicies: Readonly<Record<string, Readonly<{ site: string; home?: unknown }>>>;
  export const listingWorkTabPolicy: import('./workflowTabLifecycle').WorkTabPolicy;
}
