package ci.openlab.nexusrh.finance.application.fne.port;

import ci.openlab.nexusrh.finance.application.fne.Specimen;

import java.util.List;

public interface Specimens {
    void save(Specimen specimen);

    List<Specimen> latest(int limit);
}
