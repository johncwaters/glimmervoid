import type { ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

interface OpenDeviceRequests {
  track(connection: Socket, response: ServerResponse, deviceId: string): void;
  trackUpgrade(connection: Socket, deviceId: string): void;
  connectedDevices(): Set<string>;
  closeUntrusted(isDeviceTrusted: (deviceId: string) => boolean): void;
}

function createOpenDeviceRequests(noteActivity: (id: string) => void): OpenDeviceRequests {
  const upgrades = new Map<Socket, string>();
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
    response.once('close', () => {
      deviceIdByResponse.delete(response);
      noteActivity(deviceId);
    });
  }

  function trackUpgrade(connection: Socket, deviceId: string): void {
    upgrades.set(connection, deviceId);
    connection.once('close', () => {
      upgrades.delete(connection);
      noteActivity(deviceId);
    });
  }

  function connectedDevices(): Set<string> {
    const devices = new Set(upgrades.values());
    for (const responses of deviceIdByResponseByConnection.values()) {
      for (const id of responses.values()) devices.add(id);
    }
    return devices;
  }

  function closeUntrusted(isDeviceTrusted: (deviceId: string) => boolean): void {
    for (const [connection, deviceIdByResponse] of [...deviceIdByResponseByConnection]) {
      if ([...deviceIdByResponse.values()].every(isDeviceTrusted)) continue;
      connection.destroy();
    }
  }

  return { track, trackUpgrade, connectedDevices, closeUntrusted };
}

export { createOpenDeviceRequests };
