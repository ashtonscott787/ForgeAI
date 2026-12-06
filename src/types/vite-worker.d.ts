// Vite's `?worker` imports, used for the editor's background workers.
declare module "*?worker&inline" {
  const WorkerFactory: { new (): Worker };
  export default WorkerFactory;
}
