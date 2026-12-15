import Pyroscope from '@pyroscope/nodejs';

export function startProfiler(serverAddress: string): void {
  Pyroscope.init({ serverAddress, appName: 'glimmervoid', wall: { collectCpuTime: true } });
  Pyroscope.start();
}
