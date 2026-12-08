/**
 * Minimal, zero-leak WebGL2 fullscreen quad helper for Spacefold GPU shaders.
 * Returns null cleanly when shader compilation or linking fails so callers
 * degrade gracefully to Canvas2D/SVG fallbacks without throwing.
 */

const FULLSCREEN_VERTEX_SHADER = `#version 300 es
precision highp float;
in vec2 aPosition;
void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

const FULLSCREEN_QUAD_VERTS = new Float32Array([
  -1.0, -1.0,
   1.0, -1.0,
  -1.0,  1.0,
   1.0,  1.0,
]);

export interface FullscreenProgramHandle {
  readonly program: WebGLProgram;
  readonly draw: () => void;
  readonly dispose: () => void;
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) {
    return null;
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function createFullscreenProgram(
  gl: WebGL2RenderingContext,
  fragmentSource: string,
): FullscreenProgramHandle | null {
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, FULLSCREEN_VERTEX_SHADER);
  if (!vertexShader) {
    return null;
  }

  const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  if (!fragmentShader) {
    gl.deleteShader(vertexShader);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vertexShader);
    gl.deleteShader(fragmentShader);
    return null;
  }

  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    gl.deleteShader(vertexShader);
    gl.deleteShader(fragmentShader);
    return null;
  }

  const positionBuffer = gl.createBuffer();
  if (!positionBuffer) {
    gl.deleteProgram(program);
    gl.deleteShader(vertexShader);
    gl.deleteShader(fragmentShader);
    return null;
  }

  const vao = gl.createVertexArray();
  if (vao) {
    gl.bindVertexArray(vao);
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, FULLSCREEN_QUAD_VERTS, gl.STATIC_DRAW);

  const posLoc = gl.getAttribLocation(program, 'aPosition');
  if (posLoc >= 0) {
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
  }

  if (vao) {
    gl.bindVertexArray(null);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, null);

  let disposed = false;

  return {
    program,
    draw: () => {
      if (disposed) {
        return;
      }
      if (vao) {
        gl.bindVertexArray(vao);
      } else {
        gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
        if (posLoc >= 0) {
          gl.enableVertexAttribArray(posLoc);
          gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
        }
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (vao) {
        gl.bindVertexArray(null);
      }
    },
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      if (vao) {
        gl.deleteVertexArray(vao);
      }
      gl.deleteBuffer(positionBuffer);
      gl.deleteShader(vertexShader);
      gl.deleteShader(fragmentShader);
      gl.deleteProgram(program);
      const canvasNode = gl.canvas;
      if (canvasNode && 'isConnected' in canvasNode && canvasNode.isConnected) {
        queueMicrotask(() => {
          if (!canvasNode.isConnected && !gl.isContextLost()) {
            gl.getExtension('WEBGL_lose_context')?.loseContext();
          }
        });
      } else if (!gl.isContextLost()) {
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
    },
  };
}
