package ci.openlab.nexusrh.finance.application.fne.port;

import ci.openlab.nexusrh.finance.application.fne.Platform;
import ci.openlab.nexusrh.finance.domain.fne.Environment;

import java.util.Optional;

public interface PlatformStore {
    Optional<Platform> find(Environment environment);

    void save(Platform platform);

    void recordStickers(Environment environment, int balance, boolean warning);
}
