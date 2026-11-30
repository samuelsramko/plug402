package io.github.samuelsramko.plug402.okhttp

import io.github.samuelsramko.plug402.X402Client
import okhttp3.OkHttpClient

/** `OkHttpClient.Builder().x402(client).build()` adds an [X402Interceptor]. */
public fun OkHttpClient.Builder.x402(client: X402Client): OkHttpClient.Builder = addInterceptor(X402Interceptor(client))
