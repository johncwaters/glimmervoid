declare const AudioWorkletProcessor: new () => { readonly port: MessagePort };
declare function registerProcessor(name: string, processor: new () => object): void;

class PcmTapProcessor extends AudioWorkletProcessor {
  process(inputs: Float32Array[][]): boolean {
    const firstChannel = inputs[0]?.[0];
    if (firstChannel) this.port.postMessage(firstChannel.slice());
    return true;
  }
}

registerProcessor('pcm-tap', PcmTapProcessor);
