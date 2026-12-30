/*
 * Narrow C ABI over llama.cpp for Dirgha Run.
 *
 * The Rust side never sees llama.cpp structs: every call crosses this shim,
 * which is compiled against the pinned llama.cpp headers (v1.2.0) and linked
 * against libllama/libggml. Keep this surface small and stable.
 */

#define _POSIX_C_SOURCE 200809L

#include "llama.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef struct dr_llama {
    struct llama_model * model;
    struct llama_context * ctx;
    const struct llama_vocab * vocab;
    int32_t n_ctx;
    int32_t n_batch;
} dr_llama;

static double dr_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double) ts.tv_sec * 1000.0 + (double) ts.tv_nsec / 1e6;
}

static void dr_quiet_log(enum ggml_log_level level, const char * text, void * user_data) {
    (void) user_data;
    if (level >= GGML_LOG_LEVEL_ERROR) {
        fputs(text, stderr);
    }
}

void dr_llama_set_quiet(int32_t quiet) {
    if (quiet) {
        llama_log_set(dr_quiet_log, NULL);
    }
}

void dr_llama_backend_init(void) {
    llama_backend_init();
}

void dr_llama_backend_free(void) {
    llama_backend_free();
}

const char * dr_llama_version(void) {
    return llama_version();
}

const char * dr_llama_system_info(void) {
    return llama_print_system_info();
}

int32_t dr_llama_supports_gpu_offload(void) {
    return llama_supports_gpu_offload() ? 1 : 0;
}

dr_llama * dr_llama_load(const char * path, int32_t n_gpu_layers, uint32_t n_ctx, int32_t n_threads, char * err, size_t err_len) {
    if (err && err_len) err[0] = 0;

    struct llama_model_params mp = llama_model_default_params();
    mp.n_gpu_layers = n_gpu_layers;

    struct llama_model * model = llama_model_load_from_file(path, mp);
    if (!model) {
        snprintf(err, err_len, "llama_model_load_from_file failed for %s", path);
        return NULL;
    }
    if (llama_model_has_encoder(model)) {
        llama_model_free(model);
        snprintf(err, err_len, "encoder models are not supported by the dirgha-run spike");
        return NULL;
    }

    struct llama_context_params cp = llama_context_default_params();
    if (n_ctx > 0) cp.n_ctx = n_ctx;
    if (n_threads > 0) {
        cp.n_threads = n_threads;
        cp.n_threads_batch = n_threads;
    }
    cp.no_perf = true;

    struct llama_context * ctx = llama_init_from_model(model, cp);
    if (!ctx) {
        llama_model_free(model);
        snprintf(err, err_len, "llama_init_from_model failed");
        return NULL;
    }

    dr_llama * h = (dr_llama *) calloc(1, sizeof(dr_llama));
    if (!h) {
        llama_free(ctx);
        llama_model_free(model);
        snprintf(err, err_len, "out of memory");
        return NULL;
    }
    h->model = model;
    h->ctx = ctx;
    h->vocab = llama_model_get_vocab(model);
    h->n_ctx = (int32_t) llama_n_ctx(ctx);
    h->n_batch = (int32_t) llama_n_batch(ctx);
    return h;
}

void dr_llama_free(dr_llama * h) {
    if (!h) return;
    if (h->ctx) llama_free(h->ctx);
    if (h->model) llama_model_free(h->model);
    free(h);
}

int32_t dr_llama_n_ctx(const dr_llama * h) {
    return h ? h->n_ctx : 0;
}

int32_t dr_llama_n_batch(const dr_llama * h) {
    return h ? h->n_batch : 0;
}

int32_t dr_llama_model_info(
    const dr_llama * h,
    char * desc, size_t desc_len,
    uint64_t * n_params, uint64_t * model_size,
    int32_t * n_ctx_train, int32_t * n_embd, int32_t * n_layer, int32_t * n_head, int32_t * n_vocab
) {
    if (!h || !h->model) return -1;
    if (desc && desc_len) llama_model_desc(h->model, desc, desc_len);
    if (n_params) *n_params = llama_model_n_params(h->model);
    if (model_size) *model_size = llama_model_size(h->model);
    if (n_ctx_train) *n_ctx_train = llama_model_n_ctx_train(h->model);
    if (n_embd) *n_embd = llama_model_n_embd(h->model);
    if (n_layer) *n_layer = llama_model_n_layer(h->model);
    if (n_head) *n_head = llama_model_n_head(h->model);
    if (n_vocab) *n_vocab = llama_vocab_n_tokens(h->vocab);
    return 0;
}

int32_t dr_llama_chat_template(const dr_llama * h, char * buf, int32_t buf_len) {
    if (!h || !h->model) return -1;
    const char * tmpl = llama_model_chat_template(h->model, NULL);
    if (!tmpl) return -1;
    int32_t n = (int32_t) strlen(tmpl);
    if (buf && buf_len > 0) {
        int32_t copy = n < buf_len - 1 ? n : buf_len - 1;
        memcpy(buf, tmpl, (size_t) copy);
        buf[copy] = 0;
    }
    return n;
}

int32_t dr_llama_chat_apply(
    const dr_llama * h,
    const char ** roles, const char ** contents, int32_t n_msgs,
    int32_t add_ass, char * buf, int32_t buf_len
) {
    if (!h || !h->model) return -1;
    const char * tmpl = llama_model_chat_template(h->model, NULL);
    if (!tmpl) return -1;
    struct llama_chat_message * msgs = (struct llama_chat_message *) calloc(
        (size_t) (n_msgs > 0 ? n_msgs : 1), sizeof(struct llama_chat_message));
    if (!msgs) return -1;
    for (int32_t i = 0; i < n_msgs; ++i) {
        msgs[i].role = roles[i];
        msgs[i].content = contents[i];
    }
    int32_t n = llama_chat_apply_template(tmpl, msgs, (size_t) n_msgs, add_ass != 0, buf, buf_len);
    free(msgs);
    return n;
}

int32_t dr_llama_tokenize(
    const dr_llama * h, const char * text, int32_t text_len,
    int32_t add_special, int32_t parse_special,
    int32_t * out, int32_t max_out
) {
    if (!h || !h->vocab) return -1;
    return llama_tokenize(h->vocab, text, text_len, (llama_token *) out, max_out, add_special != 0, parse_special != 0);
}

int32_t dr_llama_detokenize(
    const dr_llama * h, const int32_t * tokens, int32_t n_tokens,
    char * out, int32_t max_out
) {
    if (!h || !h->vocab) return -1;
    return llama_detokenize(h->vocab, (const llama_token *) tokens, n_tokens, out, max_out, false, true);
}

int32_t dr_llama_token_to_piece(const dr_llama * h, int32_t token, char * out, int32_t max_out) {
    if (!h || !h->vocab) return -1;
    return llama_token_to_piece(h->vocab, (llama_token) token, out, max_out, 0, true);
}

int32_t dr_llama_is_eog(const dr_llama * h, int32_t token) {
    if (!h || !h->vocab) return 0;
    return llama_vocab_is_eog(h->vocab, (llama_token) token) ? 1 : 0;
}

/*
 * Generate up to max_tokens tokens. Returns 0 on success and fills out_n,
 * out_finish_reason (0 stop, 1 length), out_ttft_ms and out_total_ms.
 * Returns -1 on error with a message in err.
 */
int32_t dr_llama_generate(
    dr_llama * h,
    const char * prompt, int32_t prompt_len,
    int32_t max_tokens,
    float temperature, float top_p, int32_t top_k, uint32_t seed,
    const char * grammar, const char * grammar_root,
    int32_t * out_tokens, int32_t max_out_tokens,
    int32_t * out_n, int32_t * out_finish_reason,
    double * out_ttft_ms, double * out_total_ms,
    char * err, size_t err_len
) {
    if (err && err_len) err[0] = 0;
    if (!h || !h->ctx || !h->vocab) {
        snprintf(err, err_len, "engine not loaded");
        return -1;
    }
    if (max_tokens <= 0 || max_out_tokens <= 0) {
        snprintf(err, err_len, "max_tokens must be positive");
        return -1;
    }

    llama_memory_clear(llama_get_memory(h->ctx), true);

    int32_t n_prompt = -llama_tokenize(h->vocab, prompt, prompt_len, NULL, 0, true, true);
    if (n_prompt <= 0) {
        snprintf(err, err_len, "tokenize failed (%d)", n_prompt);
        return -1;
    }
    if (n_prompt > h->n_batch) {
        snprintf(err, err_len, "prompt has %d tokens, batch limit is %d", n_prompt, h->n_batch);
        return -1;
    }
    if (n_prompt + max_tokens > h->n_ctx) {
        max_tokens = h->n_ctx - n_prompt;
        if (max_tokens <= 0) {
            snprintf(err, err_len, "prompt fills the context (%d tokens, n_ctx %d)", n_prompt, h->n_ctx);
            return -1;
        }
    }

    llama_token * prompt_tokens = (llama_token *) malloc(sizeof(llama_token) * (size_t) n_prompt);
    if (!prompt_tokens) {
        snprintf(err, err_len, "out of memory");
        return -1;
    }
    int32_t n_tok = llama_tokenize(h->vocab, prompt, prompt_len, prompt_tokens, n_prompt, true, true);
    if (n_tok < 0) {
        free(prompt_tokens);
        snprintf(err, err_len, "tokenize failed");
        return -1;
    }
    n_prompt = n_tok;

    struct llama_sampler_chain_params sp = llama_sampler_chain_default_params();
    sp.no_perf = true;
    struct llama_sampler * smpl = llama_sampler_chain_init(sp);
    if (!smpl) {
        free(prompt_tokens);
        snprintf(err, err_len, "sampler chain init failed");
        return -1;
    }
    if (grammar && grammar[0]) {
        struct llama_sampler * g = llama_sampler_init_grammar(
            h->vocab, grammar, (grammar_root && grammar_root[0]) ? grammar_root : "root");
        if (!g) {
            llama_sampler_free(smpl);
            free(prompt_tokens);
            snprintf(err, err_len, "grammar parse failed");
            return -1;
        }
        llama_sampler_chain_add(smpl, g);
    }
    if (temperature <= 0.0f) {
        llama_sampler_chain_add(smpl, llama_sampler_init_greedy());
    } else {
        if (top_k > 0) llama_sampler_chain_add(smpl, llama_sampler_init_top_k(top_k));
        if (top_p > 0.0f && top_p < 1.0f) llama_sampler_chain_add(smpl, llama_sampler_init_top_p(top_p, 1));
        llama_sampler_chain_add(smpl, llama_sampler_init_temp(temperature));
        llama_sampler_chain_add(smpl, llama_sampler_init_dist(seed));
    }

    struct llama_batch_ext * batch = llama_batch_ext_init(h->ctx);
    if (!batch) {
        llama_sampler_free(smpl);
        free(prompt_tokens);
        snprintf(err, err_len, "batch init failed");
        return -1;
    }
    for (int32_t i = 0; i < n_prompt; ++i) {
        int32_t idx = llama_batch_ext_add_token(batch, 0, prompt_tokens[i]);
        llama_pos pos = i;
        llama_batch_ext_set_pos(batch, idx, &pos);
    }
    llama_batch_ext_set_output_logits(batch, n_prompt - 1, true);

    double t_start = dr_now_ms();
    double t_first = 0.0;
    int32_t n_pos = 0;
    int32_t n_tokens = n_prompt;
    int32_t n_out = 0;
    int32_t finish = 0;
    int32_t rc = 0;

    for (;;) {
        int32_t pr = llama_process(h->ctx, LLAMA_PROCESS_TYPE_DECODE, batch);
        if (pr != 0) {
            snprintf(err, err_len, "llama_process failed (%d)", pr);
            rc = -1;
            break;
        }
        n_pos += n_tokens;

        llama_token tok = llama_sampler_sample(smpl, h->ctx, -1);
        if (llama_vocab_is_eog(h->vocab, tok)) {
            finish = 0;
            break;
        }
        if (n_out >= max_tokens || n_out >= max_out_tokens) {
            finish = 1;
            break;
        }
        if (n_out == 0) t_first = dr_now_ms();
        out_tokens[n_out++] = (int32_t) tok;
        if (n_out >= max_tokens || n_out >= max_out_tokens) {
            finish = 1;
            break;
        }

        llama_batch_ext_clear(batch);
        int32_t idx = llama_batch_ext_add_token(batch, 0, tok);
        llama_pos pos = n_pos;
        llama_batch_ext_set_pos(batch, idx, &pos);
        llama_batch_ext_set_output_logits(batch, idx, true);
        n_tokens = 1;
    }

    double t_end = dr_now_ms();
    llama_batch_ext_free(batch);
    llama_sampler_free(smpl);
    free(prompt_tokens);

    if (out_n) *out_n = n_out;
    if (out_finish_reason) *out_finish_reason = finish;
    if (out_ttft_ms) *out_ttft_ms = n_out > 0 ? (t_first - t_start) : (t_end - t_start);
    if (out_total_ms) *out_total_ms = t_end - t_start;
    return rc;
}
