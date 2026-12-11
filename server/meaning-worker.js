/**
 * Turns text into numbers that are close together when two texts mean much the same thing, whatever the
 * words and whichever language (server/meaning.js starts this in a process of its own, so the memory the
 * model takes is given back when it stops, and a crash here cannot take the vault down with it).
 * The model is a small multilingual sentence model, run on the CPU and downloaded once into system/models.
 */

const MODEL = process.env.MEANING_MODEL;

let loading = null;

function load() {
  loading ||= (async () => {
    const T = await import('@huggingface/transformers');
    T.env.cacheDir = process.env.MEANING_MODELS;
    T.env.allowLocalModels = false;
    return T.pipeline('feature-extraction', MODEL, {
      dtype: 'q8',
      session_options: { intraOpNumThreads: 1, interOpNumThreads: 1, enableCpuMemArena: false, enableMemPattern: false },
    });
  })().catch((err) => {
    loading = null; // try again next time (the download may have failed)
    throw err;
  });
  return loading;
}

process.on('message', async (job) => {
  if (job?.type === 'exit') process.exit(0);
  if (job?.type !== 'embed') return;
  try {
    const extract = await load();
    const texts = (job.texts || []).map((t) => String(t).slice(0, 2000));
    const out = texts.length ? await extract(texts, { pooling: 'mean', normalize: true }) : null;
    const data = out ? Buffer.from(out.data.buffer, out.data.byteOffset, out.data.byteLength).toString('base64') : '';
    process.send({ id: job.id, type: 'done', count: texts.length, size: out ? out.dims.at(-1) : 0, data });
  } catch (err) {
    process.send({ id: job.id, type: 'error', message: String(err?.message || err) });
  }
});

process.on('disconnect', () => process.exit(0));
