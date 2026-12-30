const LINKED_PROJECT_KEY = /^machine:([a-z0-9-]+):/;

function linkedProjectKey(machineId: string, projectPath: string): string {
  return `machine:${machineId}:${projectPath}`;
}

function machineIdOfProjectKey(project: string): string | null {
  return LINKED_PROJECT_KEY.exec(project)?.[1] ?? null;
}

export { linkedProjectKey, machineIdOfProjectKey };
