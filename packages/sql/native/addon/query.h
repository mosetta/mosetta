#pragma once
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef napi_value Value;
typedef napi_env Env;
typedef struct Job Job;
extern Job *sql_new(Env, const char *, size_t, const char *, size_t, uint32_t, bool);
extern bool sql_bind(Job *, int32_t, int64_t, double, const void *, size_t);
extern void sql_run(Job *);
extern void sql_drop(Job *);
extern Value sql_output(Job *, Env, int32_t *);

typedef struct {
    Job *job;
    napi_deferred defer;
    napi_async_work work;
} Task;

static Value invalid(Env e, const char *reason) {
    napi_throw_type_error(e, NULL, reason);
    return NULL;
}

static bool integer(Env e, Value value, uint32_t max, uint32_t *out) {
    double d;
    if (napi_get_value_double(e, value, &d) != napi_ok || !isfinite(d) ||
        d < 0 || d > max || d != trunc(d)) return false;
    *out = (uint32_t)d;
    return true;
}

static char *string(Env e, Value value, size_t *len) {
    if (napi_get_value_string_utf8(e, value, NULL, 0, len) != napi_ok || *len > 16777216) return NULL;
    char *s = malloc(*len + 1);
    if (s && napi_get_value_string_utf8(e, value, s, *len + 1, len) == napi_ok) return s;
    free(s);
    return NULL;
}

// Result values are materialized only on the owning JS thread, including a copy of every blob.
Value js_value(Env e, int32_t tag, int64_t i, double d, const void *p, size_t n) {
    Value v;
    napi_status status;
    switch (tag) {
        case 1: status = napi_create_bigint_int64(e, i, &v); break;
        case 2: status = napi_create_double(e, d, &v); break;
        case 3: status = napi_create_string_utf8(e, p, n, &v); break;
        case 4: status = napi_create_buffer_copy(e, n, p, NULL, &v); break;
        case 5: status = napi_create_bigint_uint64(e, (uint64_t)i, &v); break;
        case 6: status = napi_get_undefined(e, &v); break;
        default: status = napi_get_null(e, &v);
    }
    return status == napi_ok ? v : NULL;
}

Value js_array(Env e, size_t n) {
    Value a;
    return napi_create_array_with_length(e, n, &a) == napi_ok ? a : NULL;
}

bool js_set(Env e, Value a, size_t i, Value v) {
    return a && v && i <= UINT32_MAX && napi_set_element(e, a, (uint32_t)i, v) == napi_ok;
}

Value js_result(Env e, Value cols, Value rows, uint64_t affected, Value id, Value idx) {
    Value r, n;
    if (!cols || !rows || !id || !idx || napi_create_object(e, &r) != napi_ok ||
        napi_create_bigint_uint64(e, affected, &n) != napi_ok) return NULL;
    const napi_property_descriptor fields[] = {
        { "columns", NULL, NULL, NULL, NULL, cols, napi_default_jsproperty, NULL },
        { "rows", NULL, NULL, NULL, NULL, rows, napi_default_jsproperty, NULL },
        { "affected", NULL, NULL, NULL, NULL, n, napi_default_jsproperty, NULL },
        { "lastInsertId", NULL, NULL, NULL, NULL, id, napi_default_jsproperty, NULL },
        { "replicationIndex", NULL, NULL, NULL, NULL, idx, napi_default_jsproperty, NULL },
    };
    return napi_define_properties(e, r, sizeof fields / sizeof fields[0], fields) == napi_ok ? r : NULL;
}

static void run(Env e, void *data) {
    (void)e;
    sql_run(((Task *)data)->job);
}

static void complete(Env e, napi_status status, void *data) {
    Task *t = data;
    int32_t failed = 0;
    Value result = status == napi_ok ? sql_output(t->job, e, &failed) : NULL;
    napi_deferred defer = t->defer;
    napi_delete_async_work(e, t->work);
    sql_drop(t->job);
    free(t);
    if (!failed && result) {
        napi_resolve_deferred(e, defer, result);
        return;
    }
    Value error;
    bool pending = false;
    napi_is_exception_pending(e, &pending);
    if (pending) {
        if (napi_get_and_clear_last_exception(e, &error) != napi_ok) return;
    } else {
        if (!result && napi_create_string_utf8(e, "SQL job cancelled or conversion failed", NAPI_AUTO_LENGTH, &result) != napi_ok) return;
        if (napi_create_error(e, NULL, result, &error) != napi_ok) return;
    }
    napi_reject_deferred(e, defer, error);
}

static Value schedule(Env e, Job *job) {
    Task *t = calloc(1, sizeof(Task));
    Value promise, label;
    if (t) t->job = job;
    if (t && napi_create_string_utf8(e, "mosetta.sql", NAPI_AUTO_LENGTH, &label) == napi_ok &&
        napi_create_promise(e, &t->defer, &promise) == napi_ok &&
        napi_create_async_work(e, NULL, label, run, complete, t, &t->work) == napi_ok &&
        napi_queue_async_work(e, t->work) == napi_ok) return promise;
    if (t && t->work) napi_delete_async_work(e, t->work);
    sql_drop(job);
    free(t);
    napi_throw_error(e, NULL, "Unable to queue SQL job");
    return NULL;
}

static bool bind_one(Env e, Job *job, Value v, size_t *remaining) {
    napi_valuetype type;
    if (napi_typeof(e, v, &type) != napi_ok) return false;
    int64_t i;
    double d;
    bool ok;
    void *p;
    size_t n;
    napi_typedarray_type kind;
    Value backing;
    switch (type) {
        case napi_null: return sql_bind(job, 0, 0, 0, NULL, 0);
        case napi_number:
            if (napi_get_value_double(e, v, &d) != napi_ok || !isfinite(d)) return false;
            if (trunc(d) != d) return sql_bind(job, 2, 0, d, NULL, 0);
            if (fabs(d) > 9007199254740991.) return false;
            return sql_bind(job, 1, (int64_t)d, 0, NULL, 0);
        case napi_bigint:
            if (napi_get_value_bigint_int64(e, v, &i, &ok) != napi_ok || !ok) return false;
            return sql_bind(job, 1, i, 0, NULL, 0);
        case napi_string:
            p = string(e, v, &n);
            if (!p) return false;
            ok = n <= *remaining && sql_bind(job, 3, 0, 0, p, n);
            free(p);
            if (ok) *remaining -= n;
            return ok;
        case napi_object:
            // Copy only stable bytes. A SharedArrayBuffer can change concurrently.
            if (napi_is_typedarray(e, v, &ok) != napi_ok || !ok ||
                napi_get_typedarray_info(e, v, &kind, &n, &p, &backing, NULL) != napi_ok ||
                kind != napi_uint8_array || (n && !p) || n > *remaining ||
                napi_is_arraybuffer(e, backing, &ok) != napi_ok || !ok ||
                napi_is_detached_arraybuffer(e, backing, &ok) != napi_ok || ok) return false;
            *remaining -= n;
            return sql_bind(job, 4, 0, 0, p, n);
        default: return false;
    }
}

// Upstream uses the name as a path component, including on namespace creation.
static bool namespace_ok(const char *ns, size_t n) {
    if (!ns || !n || n > 255 || !strcmp(ns, ".") || !strcmp(ns, "..")) return false;
    for (size_t i = 0; i < n; ++i) {
        unsigned char c = (unsigned char)ns[i];
        if (c == '/' || c == '\\' || c < 32 || c == 127) return false;
    }
    return true;
}

static Value submit(Env e, napi_callback_info info, bool create) {
    size_t argc = 7, n = 0, m = 0, remaining = 64 * 1024 * 1024;
    Value args[7];
    bool primary = false;
    uint32_t count = 0, lane = UINT32_MAX;
    if (napi_get_cb_info(e, info, &argc, args, NULL, NULL) != napi_ok) goto bad;
    if (create) {
        if (argc != 1) goto bad;
    } else {
        if ((argc != 3 && argc != 5 && argc != 6) || napi_get_array_length(e, args[2], &count) != napi_ok || count > 32766) goto bad;
        if (argc >= 5) {
            size_t len;
            napi_valuetype kind;
            if (napi_get_value_string_utf8(e, args[3], NULL, 0, &len) != napi_ok || len ||
                napi_typeof(e, args[4], &kind) != napi_ok) goto bad;
            if (argc == 6 && napi_get_value_bool(e, args[5], &primary) != napi_ok) goto bad;
            if ((argc == 5 || kind != napi_null) && !integer(e, args[4], 7, &lane)) goto bad;
        }
    }
    char *ns = string(e, args[0], &n);
    char *sql = create ? NULL : string(e, args[1], &m);
    if (!namespace_ok(ns, n) || (!create && (!sql || !m || strlen(sql) != m))) {
        free(ns);
        free(sql);
        goto bad;
    }
    Job *job = sql_new(e, ns, n, sql, m, lane, primary);
    free(ns);
    free(sql);
    if (!job) {
        napi_throw_error(e, NULL, "SQL server stopped or owned by another environment");
        return NULL;
    }
    for (uint32_t i = 0; i < count; ++i) {
        Value arg;
        if (napi_get_element(e, args[2], i, &arg) != napi_ok || !bind_one(e, job, arg, &remaining)) {
            sql_drop(job);
            goto bad;
        }
    }
    return schedule(e, job);
bad:
    return invalid(e, "Invalid namespace, SQL, parameters or session slot");
}

static Value create_db(Env e, napi_callback_info info) { return submit(e, info, true); }
static Value query(Env e, napi_callback_info info) { return submit(e, info, false); }
