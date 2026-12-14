// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.
export namespace DataPlaneHostUtils {
    const dataPlaneHostSuffix = ".azure-apicenter.ms";
    const hostNamePattern = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

    // Returns the lower-cased API Center data plane host name, or undefined when the value
    // is not an HTTPS URL (or bare host) under the API Center data plane domain.
    export function normalizeDataPlaneHost(runtimeUrl: string | undefined | null): string | undefined {
        let value = (runtimeUrl ?? "").trim();
        if (!value) {
            return undefined;
        }
        if (!/^https:\/\//i.test(value)) {
            if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//")) {
                return undefined;
            }
            value = `https://${value}`;
        }
        let url: URL;
        try {
            url = new URL(value);
        } catch {
            return undefined;
        }
        const path = url.pathname.replace(/\/+$/, "").toLowerCase();
        if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash
            || (path !== "" && path !== "/workspaces/default")) {
            return undefined;
        }
        const host = url.hostname.toLowerCase();
        if (!hostNamePattern.test(host) || !host.endsWith(dataPlaneHostSuffix) || host.length <= dataPlaneHostSuffix.length) {
            return undefined;
        }
        return host;
    }

    export function isValidDataPlaneHost(domain: string | undefined | null): boolean {
        return !!domain && normalizeDataPlaneHost(domain) === domain.toLowerCase();
    }
}