declare module "forkcheck" {
  export type CheckAPI = import("./CheckAPI.ts").CheckAPI
  export type SpawnOptions = import("./CheckAPI.ts").SpawnOptions
}
