# syntax=docker/dockerfile:1.7
# Service finance (Java 21) : certification FNE et écritures comptables.
# Le jar est construit par la CI (`mvn package`), comme les `dist` des autres
# images : cette image n'embarque ni Maven ni le JDK.
FROM eclipse-temurin:21-jre-alpine
RUN apk upgrade --no-cache
RUN addgroup -g 1001 finance && adduser -u 1001 -G finance -s /sbin/nologin -D finance
WORKDIR /app
COPY --chown=1001:1001 apps/finance/bootstrap/target/finance.jar ./finance.jar
USER 1001
EXPOSE 4091
# enableAIAcaIssuers : le site de la DGI n'envoie pas son certificat
#   intermédiaire. Java va le chercher à l'adresse indiquée dans le certificat ;
#   la chaîne reste vérifiée jusqu'à une autorité connue.
# MaxRAMPercentage : le reste de la limite mémoire sert hors du tas (threads,
#   métaclasses) ; au-delà, le pod serait tué par le noyau.
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=60", "-XX:+ExitOnOutOfMemoryError", "-Djava.io.tmpdir=/tmp", "-Dcom.sun.security.enableAIAcaIssuers=true", "-jar", "finance.jar"]
