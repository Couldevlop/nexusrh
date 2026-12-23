package ci.openlab.nexusrh.finance.config;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class DatabaseUrlTest {
    @Test
    void traduitLeFormatDeLapi() {
        assertThat(DatabaseUrl.parse("postgresql://u:p%40+x@db:5432/nexus?schema=public&sslmode=require"))
                .isEqualTo(new DatabaseUrl("jdbc:postgresql://db:5432/nexus?sslmode=require", "u", "p@+x"));
        assertThat(DatabaseUrl.parse("postgres://u:a@b@db/n")).isEqualTo(new DatabaseUrl("jdbc:postgresql://db/n", "u", "a@b"));
        assertThatThrownBy(() -> DatabaseUrl.parse("")).isInstanceOf(IllegalStateException.class);
        assertThat(DatabaseUrl.parse("postgres://u:secret@db/n").toString()).doesNotContain("secret");
    }
}
