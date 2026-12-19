// Per-connection accelerator. The SQLite Float32 projection remains authoritative.
// The norm of the quantization residual bounds the score error by Cauchy-Schwarz.
export class VectorBounds {
  private generation = '';
  private bytes = 0;
  private entries = new Map<string, { codes: Int8Array; scale: number; error: number }>();
  reset(generation: string) {
    if (!generation || generation !== this.generation) {
      this.entries.clear();
      this.bytes = 0;
      this.generation = generation;
    }
  }
  remember(id: string, x: Float32Array) {
    if (
      this.entries.has(id) ||
      this.entries.size >= 2048 ||
      this.bytes + x.length > 4 * 1024 * 1024
    )
      return;
    let peak = 0;
    for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
    if (!Number.isFinite(peak) || peak === 0) return;
    const scale = peak / 127,
      codes = new Int8Array(x.length);
    let squared = 0;
    for (let i = 0; i < x.length; i++) {
      codes[i] = Math.round(x[i] / scale);
      const delta = x[i] - codes[i] * scale;
      squared += delta * delta;
    }
    this.entries.set(id, { codes, scale, error: Math.sqrt(squared) });
    this.bytes += x.length;
  }
  below(id: string, q: Float32Array, norm: number, threshold: number) {
    const entry = this.entries.get(id);
    if (!entry || entry.codes.length !== q.length) return false;
    let sum = 0;
    for (let i = 0; i < q.length; i++) sum += q[i] * entry.codes[i];
    // Only discard strictly inferior points. Leave ties and near ties to exact ranking.
    return sum * entry.scale + entry.error * norm + 1e-6 < threshold;
  }
}
