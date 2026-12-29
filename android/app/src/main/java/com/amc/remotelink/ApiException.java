package com.amc.remotelink;

/** 网关或电脑端返回的非 2xx 错误。 */
public class ApiException extends Exception {
    public final int status;

    public ApiException(int status, String message) {
        super(message);
        this.status = status;
    }
}
