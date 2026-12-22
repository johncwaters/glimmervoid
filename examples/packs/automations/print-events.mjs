export async function printEvents(readEvents) {
  try {
    process.stdout.write(JSON.stringify({ events: await readEvents() }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
