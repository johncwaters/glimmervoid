import { createContext } from 'solid-js';
import type { Accessor } from 'solid-js';

export const InspectorResyncContext = createContext<Accessor<number>>(() => 0);
