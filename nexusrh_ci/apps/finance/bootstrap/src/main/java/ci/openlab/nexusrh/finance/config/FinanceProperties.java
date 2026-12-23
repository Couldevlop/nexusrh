package ci.openlab.nexusrh.finance.config;

import org.springframework.boot.context.properties.ConfigurationProperties;

import java.time.Duration;
import java.util.Set;

@ConfigurationProperties("finance")
public record FinanceProperties(String databaseUrl, String encryptionKey, String encryptionKeyPrevious, String fneTestUrl,
                                Set<String> fneAllowedHosts, Duration fneConnectTimeout, Duration fneTimeout, Duration fneSweepInterval) { }
