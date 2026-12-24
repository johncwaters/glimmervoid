import type { ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

interface OpenDeviceRequests {
  track(connection: Socket, response: ServerResponse, deviceId: string): void;
  closeUntrusted(isDeviceTrusted: (deviceId: string) => boolean): void;
}

function createOpenDeviceRequests(): OpenDeviceRequests {
  const deviceIdByResponseByConnection = new Map<Socket, Map<ServerResponse, string>>();

  function openResponsesOf(connection: Socket): Map<ServerResponse, string> {
    const known = deviceIdByResponseByConnection.get(connection);
    if (known !== undefined) return known;
    const deviceIdByResponse = new Map<ServerResponse, string>();
    deviceIdByResponseByConnection.set(connection, deviceIdByResponse);
    connection.once('close', () => deviceIdByResponseByConnection.delete(connection));
    return deviceIdByResponse;
  }

  function track(connection: Socket, response: ServerResponse, deviceId: string): void {
    const deviceIdByResponse = openResponsesOf(connection);
    deviceIdByResponse.set(response, deviceId);
    response.once('close', () => deviceIdByResponse.delete(response));
  }

  function closeUntrusted(isDeviceTrusted: (deviceId: string) => boolean): void {
    for (const [connection, deviceIdByResponse] of [...deviceIdByResponseByConnection]) {
      if ([...deviceIdByResponse.values()].every(isDeviceTrusted)) continue;
      connection.destroy();
    }
  }

  return { track, closeUntrusted };
}

export { createOpenDeviceRequests };
