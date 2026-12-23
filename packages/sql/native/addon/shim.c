#include <node_api.h>
#include <unistd.h>
#include "query.h"

extern int32_t sql_start(Env, const char *, size_t, uint16_t, bool, uint32_t, const char *, size_t);
extern int32_t sql_ownership(const char *, size_t, const char *);
extern bool sql_health(Env);
extern int32_t sql_stop(Env);
extern bool sql_release(Env, uint32_t);

static Value storage_error(Env env, int code) {
    const char *msg;
    switch (code) {
        case -5: msg = "SQL directory fenced or transfer ID mismatch"; break;
        case -4: msg = "SQL directory role mismatch"; break;
        case -3: msg = "SQL directory locked"; break;
        case -2: msg = "SQL server already started or quarantined"; break;
        default: msg = "SQL server start failed or invalid storage configuration";
    }
    napi_throw_error(env, NULL, msg);
    return NULL;
}

static bool transfer_id(const char *id, size_t length) {
    if (!id || length != 36 || strlen(id) != length || id[14] != '4' || !strchr("89ab", id[19])) return false;
    for (size_t i = 0; i < length; ++i) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (id[i] != '-') return false;
        } else if (!strchr("0123456789abcdef", id[i])) return false;
    }
    return true;
}

static Value ownership(Env env, napi_callback_info info, bool fence) {
    size_t argc = 3, len, id_len = 0;
    Value args[3], result;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != (fence ? 2 : 1)) {
        return invalid(env, "Expected storage directory and optional transfer ID");
    }
    char *dir = string(env, args[0], &len);
    char *id = fence ? string(env, args[1], &id_len) : NULL;
    if (!dir || dir[0] != '/' || strlen(dir) != len || (fence && !transfer_id(id, id_len))) {
        free(dir);
        free(id);
        return invalid(env, "Expected absolute SQL directory and a valid transfer ID");
    }
    int32_t status = sql_ownership(dir, len, id);
    free(dir);
    free(id);
    if (status < 0) return storage_error(env, status);
    if (fence) return napi_get_undefined(env, &result) == napi_ok ? result : NULL;
    if (napi_create_int32(env, status, &result) == napi_ok) return result;
    close(status);
    return NULL;
}

static Value fence(Env env, napi_callback_info info) { return ownership(env, info, true); }
static Value lock_transfer(Env env, napi_callback_info info) { return ownership(env, info, false); }

static Value health(Env env, napi_callback_info info) {
    (void)info;
    Value result;
    return napi_get_boolean(env, sql_health(env), &result) == napi_ok ? result : NULL;
}

static Value start(Env env, napi_callback_info info) {
    size_t argc = 6, len, json_len = 2;
    Value args[6], result;
    uint32_t primary, timeout;
    bool listen;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || (argc != 4 && argc != 5) ||
        !integer(env, args[1], UINT16_MAX, &primary) ||
        napi_get_value_bool(env, args[2], &listen) != napi_ok ||
        !integer(env, args[3], UINT32_MAX, &timeout) || (primary && listen)) {
        return invalid(env, "Expected directory, primary port, listen flag and shutdown timeout");
    }
    char *dir = string(env, args[0], &len);
    if (!dir || dir[0] != '/' || strlen(dir) != len) {
        free(dir);
        return invalid(env, "Expected absolute SQL directory");
    }
    char *json = argc == 5 ? string(env, args[4], &json_len) : NULL;
    if (argc == 5 && !json) {
        free(dir);
        return invalid(env, "Expected SQL options JSON");
    }
    int32_t port = sql_start(env, dir, len, (uint16_t)primary, listen, timeout, json ? json : "{}", json_len);
    free(json);
    free(dir);
    if (port < 0) return storage_error(env, port);
    return napi_create_uint32(env, (uint32_t)port, &result) == napi_ok ? result : NULL;
}

static Value stop(Env env, napi_callback_info info) {
    (void)info;
    Value result;
    return napi_create_int32(env, sql_stop(env), &result) == napi_ok ? result : NULL;
}

static Value release(Env env, napi_callback_info info) {
    size_t argc = 2;
    Value args[2], result;
    uint32_t slot;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 1 ||
        !integer(env, args[0], 7, &slot)) return invalid(env, "Expected session slot");
    if (!sql_release(env, slot)) {
        napi_throw_error(env, NULL, "SQL server stopped or session busy");
        return NULL;
    }
    return napi_get_undefined(env, &result) == napi_ok ? result : NULL;
}

static void cleanup(void *data) { sql_stop((Env)data); }

Value sql_init(Env env, Value exports) {
    const napi_property_descriptor methods[] = {
        { "health", NULL, health, NULL, NULL, NULL, napi_default, NULL },
        { "fence", NULL, fence, NULL, NULL, NULL, napi_default, NULL },
        { "lockTransfer", NULL, lock_transfer, NULL, NULL, NULL, napi_default, NULL },
        { "start", NULL, start, NULL, NULL, NULL, napi_default, NULL },
        { "stop", NULL, stop, NULL, NULL, NULL, napi_default, NULL },
        { "create", NULL, create_db, NULL, NULL, NULL, napi_default, NULL },
        { "registryReads", NULL, registry_reads, NULL, NULL, NULL, napi_default, NULL },
        { "query", NULL, query, NULL, NULL, NULL, napi_default, NULL },
        { "release", NULL, release, NULL, NULL, NULL, napi_default, NULL },
    };
    if (napi_define_properties(env, exports, sizeof methods / sizeof methods[0], methods) != napi_ok ||
        napi_add_env_cleanup_hook(env, cleanup, env) != napi_ok) {
        napi_throw_error(env, NULL, "SQL module initialization failed");
        return NULL;
    }
    return exports;
}
