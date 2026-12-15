declare const __APP_VERSION__: string;

declare module '*.css';

declare module '*?raw' {
  const contents: string;
  export default contents;
}

declare module '*?worker&url' {
  const workerUrl: string;
  export default workerUrl;
}

declare module '*?url' {
  const assetUrl: string;
  export default assetUrl;
}

declare module 'virtual:deck-viewer-source' {
  const viewerSource: string;
  export default viewerSource;
}
