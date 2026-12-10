/* WebGL2-Compositing für den Hintergrundfilter (zweistufig).
 *
 * Stufe 1 (Blur-Pass): Das Kamerabild wird in eine kleine Textur (1/4 Auflösung)
 *   gezeichnet und dabei mit 17 kreisförmig verteilten Proben weichgezeichnet.
 *   Weil die Zieltextur klein ist, wirkt derselbe Radius optisch ~4x stärker —
 *   kräftiger Weichzeichner bei sehr wenig Rechenarbeit.
 * Stufe 2 (Composite): Person (Kamerabild) und Hintergrund (Bild/Farbe oder
 *   unscharfe Textur) werden über die MediaPipe-Maske gemischt: 3x3-Boxfilter,
 *   smoothstep-Kante (0,58–0,85) und leichtes Light-Wrapping.
 *
 * Alles auf der GPU: kein getImageData, keine Pixel-Schleifen im JavaScript.
 */
'use strict';

(function () {
  const VS = `#version 300 es
    in vec2 a_position;
    out vec2 v_texCoord;
    void main() {
      gl_Position = vec4(a_position, 0.0, 1.0);
      v_texCoord = vec2((a_position.x + 1.0) * 0.5, 1.0 - (a_position.y + 1.0) * 0.5);
    }
  `;

  /* Erste Stufe: weichzeichnen in die kleine Zieltextur (Radius in Texturkoordinaten) */
  const FS_BLUR = `#version 300 es
    precision mediump float;
    in vec2 v_texCoord;
    out vec4 outColor;
    uniform sampler2D u_video;
    uniform vec2 u_step;

    void main() {
      vec3 sum = texture(u_video, v_texCoord).rgb;
      float n = 1.0;
      for (int ring = 1; ring <= 2; ring++) {
        float r = (ring == 1) ? 1.15 : 2.6;
        for (int i = 0; i < 8; i++) {
          float a = float(i) * 0.785398 + float(ring) * 0.392699;
          vec2 off = vec2(cos(a), sin(a)) * r * u_step;
          sum += texture(u_video, v_texCoord + off).rgb;
          n += 1.0;
        }
      }
      outColor = vec4(sum / n, 1.0);
    }
  `;

  const FS_COMPOSITE = `#version 300 es
    precision mediump float;
    in vec2 v_texCoord;
    out vec4 outColor;

    uniform sampler2D u_video;
    uniform sampler2D u_bg;
    uniform sampler2D u_mask;
    uniform sampler2D u_blur;
    uniform vec2 u_texelSize;
    uniform float u_edgeLow;
    uniform float u_edgeHigh;
    uniform int u_kind;        /* 0 = Bild/Farbe, 1 = Weichzeichnen */
    uniform int u_onlyBg;      /* 1 = nur Hintergrund (kein Ausschneiden) */
    uniform vec2 u_maskOff;    /* Maske mitführen (Verschiebung in Texturkoordinaten) */

    void main() {
      vec4 fg = texture(u_video, v_texCoord);
      vec3 bgColor = (u_kind == 1) ? texture(u_blur, v_texCoord).rgb
                                   : texture(u_bg, v_texCoord).rgb;
      if (u_onlyBg == 1) { outColor = vec4(bgColor, 1.0); return; }

      float m = 0.0;
      for (int x = -1; x <= 1; x++) {
        for (int y = -1; y <= 1; y++) {
          vec2 off = vec2(float(x), float(y)) * u_texelSize * 2.4;
          m += texture(u_mask, v_texCoord + off + u_maskOff).r;
        }
      }
      m /= 9.0;

      float alpha = smoothstep(u_edgeLow, u_edgeHigh, m);
      float kante = alpha * (1.0 - alpha) * 4.0;
      vec3 wrapped = mix(fg.rgb, bgColor, kante * 0.18);
      outColor = vec4(mix(bgColor, wrapped, alpha), 1.0);
    }
  `;

  class BGCompositor {
    constructor() {
      this.gl = null;
      this.canvas = null;
      this.kind = 0;
      this.bereit = false;
      this.blurTeiler = 4;      /* Blur-Zieltextur: 1/4 der Ausgabe */
      this.blurStaerke = 13;    /* Streuung der Proben (höher = stärker verwischt) */
    }

    init() {
      if (this.bereit) return true;
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, alpha: false, desynchronized: true });
      if (!gl) return false;
      this.canvas = canvas;
      this.gl = gl;

      this.progBlur = this._programm(VS, FS_BLUR);
      this.progMix = this._programm(VS, FS_COMPOSITE);
      if (!this.progBlur || !this.progMix) return false;

      this.quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);

      this.videoTex = this._tex(0, gl.LINEAR);
      this.bgTex = this._tex(1, gl.LINEAR);
      this.maskTex = this._tex(2, gl.LINEAR);
      this.blurTex = this._tex(3, gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

      gl.useProgram(this.progMix);
      gl.uniform1i(gl.getUniformLocation(this.progMix, 'u_video'), 0);
      gl.uniform1i(gl.getUniformLocation(this.progMix, 'u_bg'), 1);
      gl.uniform1i(gl.getUniformLocation(this.progMix, 'u_mask'), 2);
      gl.uniform1i(gl.getUniformLocation(this.progMix, 'u_blur'), 3);
      this.m = {
        texelSize: gl.getUniformLocation(this.progMix, 'u_texelSize'),
        edgeLow: gl.getUniformLocation(this.progMix, 'u_edgeLow'),
        edgeHigh: gl.getUniformLocation(this.progMix, 'u_edgeHigh'),
        kind: gl.getUniformLocation(this.progMix, 'u_kind'),
        onlyBg: gl.getUniformLocation(this.progMix, 'u_onlyBg'),
        maskOff: gl.getUniformLocation(this.progMix, 'u_maskOff'),
      };
      gl.useProgram(this.progBlur);
      this.bStep = gl.getUniformLocation(this.progBlur, 'u_step');
      this.bVideo = gl.getUniformLocation(this.progBlur, 'u_video');

      /* Attribut-Positionen EINMAL ermitteln — getAttribLocation pro Bild wäre
       * unnötige Arbeit im heißesten Pfad. */
      this.aPosBlur = gl.getAttribLocation(this.progBlur, 'a_position');
      this.aPosMix = gl.getAttribLocation(this.progMix, 'a_position');
      this._lastMaskSeq = -1;

      this.blurFbo = gl.createFramebuffer();
      this.bereit = true;
      this.setFarbe('#dbe4f0');
      return true;
    }

    _programm(vsSrc, fsSrc) {
      const gl = this.gl;
      const make = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          console.warn('BGCompositor-Shader:', gl.getShaderInfoLog(s));
          return null;
        }
        return s;
      };
      const vs = make(gl.VERTEX_SHADER, vsSrc);
      const fs = make(gl.FRAGMENT_SHADER, fsSrc);
      if (!vs || !fs) return null;
      const p = gl.createProgram();
      gl.attachShader(p, vs); gl.attachShader(p, fs); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        console.warn('BGCompositor-Link:', gl.getProgramInfoLog(p));
        return null;
      }
      return p;
    }

    _tex(einheit, filter) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + einheit);
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      return t;
    }

    _blurZiel(w, h) {
      if (this._bw === w && this._bh === h) return;
      const gl = this.gl;
      this._bw = w; this._bh = h;
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.blurTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.blurTex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    resize(w, h) {
      if (!this.bereit) return;
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w; this.canvas.height = h;
      }
      this.gl.viewport(0, 0, w, h);
      this._blurZiel(Math.max(2, Math.round(w / this.blurTeiler)), Math.max(2, Math.round(h / this.blurTeiler)));
    }

    setModus(mode) { this.kind = (mode === 'blur') ? 1 : 0; }

    setFarbe(hex, hell, dunkel) {
      if (!this.bereit) return;
      const c = document.createElement('canvas');
      /* Kleine Fläche mit Verlauf — die GPU interpoliert sie weich über die ganze
       * Fläche (bei 2x2 Pixel gäbe es nur eine harte Kante). */
      c.width = 64; c.height = 64;
      const x = c.getContext('2d');
      if (hell && dunkel) {
        const g = x.createLinearGradient(0, 0, c.width, c.height);
        g.addColorStop(0, hell);
        g.addColorStop(1, dunkel);
        x.fillStyle = g;
      } else {
        x.fillStyle = hex || '#dbe4f0';
      }
      x.fillRect(0, 0, c.width, c.height);
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.bgTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    }

    setBild(img) {
      if (!this.bereit || !img) return;
      const gl = this.gl;
      const c = document.createElement('canvas');
      c.width = this.canvas.width || 640;
      c.height = this.canvas.height || 480;
      const x = c.getContext('2d');
      const sk = Math.max(c.width / img.width, c.height / img.height);
      const w = img.width * sk, h = img.height * sk;
      x.drawImage(img, (c.width - w) / 2, (c.height - h) / 2, w, h);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.bgTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    }

    frame(video, maskCanvas, edgeLow, edgeHigh, maskSeq, nurHintergrund, offX, offY) {
      if (!this.bereit || !video || video.readyState < 2) return false;
      const gl = this.gl;

      /* Kamerabild hochladen (einmal pro Bild) */
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);

      /* Maske nur hochladen, wenn seit dem letzten Bild eine NEUE kam — die
       * Segmentierung läuft deutlich langsamer als die Bildausgabe. */
      if (maskCanvas && maskCanvas.width && maskSeq !== this._lastMaskSeq) {
        this._lastMaskSeq = maskSeq;
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, maskCanvas);
      }

      /* Stufe 1: Weichzeichnen in die kleine Zieltextur (nur im Blur-Modus) */
      if (this.kind === 1 && this._bw) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFbo);
        gl.viewport(0, 0, this._bw, this._bh);
        gl.useProgram(this.progBlur);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
        const pos = this.aPosBlur;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
        gl.enableVertexAttribArray(pos);
        gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
        gl.uniform1i(this.bVideo, 0);
        /* Radius in Texturkoordinaten: Faktor 6 => Proben bis ~15 Bildpunkte Abstand.
         * Zusammen mit der 1/4-Zieltextur ergibt das einen kräftigen Weichzeichner. */
        gl.uniform2f(this.bStep, (1 / this.canvas.width) * this.blurStaerke,
                              (1 / this.canvas.height) * this.blurStaerke);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      }

      /* Stufe 2: zusammensetzen */
      gl.useProgram(this.progMix);
      const pos2 = this.aPosMix;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
      gl.enableVertexAttribArray(pos2);
      gl.vertexAttribPointer(pos2, 2, gl.FLOAT, false, 0, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.uniform1f(this.m.edgeLow, edgeLow);
      gl.uniform1f(this.m.edgeHigh, edgeHigh);
      gl.uniform1i(this.m.kind, this.kind);
      gl.uniform1i(this.m.onlyBg, nurHintergrund ? 1 : 0);
      gl.uniform2f(this.m.maskOff, offX || 0, offY || 0);
      if (maskCanvas && maskCanvas.width) {
        gl.uniform2f(this.m.texelSize, 1 / maskCanvas.width, 1 / maskCanvas.height);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      return true;
    }
  }

  window.BGCompositor = BGCompositor;
})();
