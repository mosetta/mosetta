#include <node_api.h>
#include "query.h"

extern int32_t sql_start(Env, const char *, size_t, uint16_t, bool, uint32_t);
extern int32_t sql_stop(Env);
extern bool sql_release(Env, uint32_t);

static Value start(Env env, napi_callback_info info) {
    size_t argc = 5, len;
    Value args[5], result;
    uint32_t primary, timeout;
    bool listen;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 4 ||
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
    int32_t port = sql_start(env, dir, len, (uint16_t)primary, listen, timeout);
    free(dir);
    if (port < 0) {
        napi_throw_error(env, NULL, port == -3 ? "SQL directory locked" :
            port == -2 ? "SQL server already started or quarantined" : "SQL server start failed");
        return NULL;
    }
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
        { "start", NULL, start, NULL, NULL, NULL, napi_default, NULL },
        { "stop", NULL, stop, NULL, NULL, NULL, napi_default, NULL },
        { "create", NULL, create_db, NULL, NULL, NULL, napi_default, NULL },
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
