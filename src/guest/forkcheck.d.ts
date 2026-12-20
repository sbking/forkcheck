declare module "forkcheck" {
  export type CheckAPI = import("./CheckAPI.ts").CheckAPI
  export type ExploreAsyncOptions = import("./CheckAPI.ts").ExploreAsyncOptions
  export type SpawnOptions = import("./CheckAPI.ts").SpawnOptions
}
