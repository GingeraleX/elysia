/**
 * How a pipeline stage emits a frame to the client. The socket wrapper owns
 * framing and disconnects; stages only decide what to send.
 */
export type FrameSender = (frame: object) => void;
